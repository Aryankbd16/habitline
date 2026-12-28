package com.habitline.data

import java.time.LocalDate
import java.time.LocalTime
import org.junit.Assert.*
import org.junit.Test

class ReminderMessageTest {
    private val morning = LocalTime.of(8, 0)
    private val today = LocalDate.of(2026, 5, 5)
    private val weekly = FrequencyTarget(FrequencyPeriod.WEEK, 4)

    private fun message(name: String = "", description: String = "", category: String = "", time: LocalTime = morning,
                        progress: FrequencyProgress? = null, last: String? = null, variant: Int = 0) =
        requireNotNull(reminderMessage(name, description, category, time, progress, variant, lastPosted = last))

    @Test fun namesChooseRelevantActionsWithoutCategoriesOrDescriptions() {
        val examples = mapOf(
            "Learn cryptocurrency trading" to "market", "Study Java" to "problem",
            "Prepare for job interviews" to "interview question", "Practice guitar" to "piece",
            "Build my startup" to "business idea", "Learn Japanese" to "words",
            "Improve public speaking" to "your talk", "Maintain skincare routine" to "skincare",
            "Read technical documentation" to "example", "Practice photography" to "camera",
            "Develop a business idea" to "business idea", "Improve personal discipline" to "commitment"
        )
        for ((name, expected) in examples) {
            val body = message(name)
            assertTrue(name, body.contains(expected))
            assertFalse(body.contains(name))
        }
        assertTrue(message("Learn basket weaving").contains("one example"))
        assertFalse(message("Learn cryptocurrency trading").contains("invest in"))
    }

    @Test fun descriptionDisambiguatesAndTitleCanOverrideAnUnrelatedCategory() {
        assertTrue(message("Tuesday project", "Rehearse my speech for the event", "Fitness").contains("your talk"))
        assertTrue(message("Study", "Prepare for a job interview", "Study").contains("interview question"))
        assertTrue(message("Practice guitar", "A quick session", "Study").contains("piece"))
        assertTrue(message("Tuesday project", "Play a few notes on my GUITAR.").contains("piece"))
        assertTrue(message("Focus block", category = "Fitness").contains("training"))
        assertEquals(message(""), message("Blue 47"))
        assertEquals(message(""), message("Focus block", "Photography and guitar"))
        assertEquals(message(""), message("Moonlit stargazing"))
        assertEquals(message(""), message("Javascriptic"))
    }

    @Test fun fixedMessagesAdaptToLocalTime() {
        assertTrue(message("Practice guitar", time = morning).startsWith("This morning"))
        assertTrue(message("Practice guitar", time = LocalTime.of(14, 0)).startsWith("This afternoon"))
        assertTrue(message("Practice guitar", time = LocalTime.of(20, 0)).startsWith("This evening"))
        assertTrue(message("Practice guitar", time = LocalTime.of(1, 0)).startsWith("When you have a moment"))
    }

    @Test fun progressCopyDistinguishesStartingContinuingAndFinishing() {
        fun progress(count: Int) = weekly.progress(today, listOf(today.minusDays(1), today, today).take(count))
        assertTrue(message("Learn Japanese", progress = progress(0)).startsWith("0 of 4 this week. Ready to start?"))
        assertTrue(message("Learn Japanese", progress = progress(2)).startsWith("2 of 4 this week. 2 remaining."))
        val near = FrequencyTarget(FrequencyPeriod.MONTH, 3).progress(today, listOf(today.minusDays(1), today))
        assertTrue(message("Learn Japanese", progress = near).startsWith("2 of 3 this month. One session left."))
        val saturday = LocalDate.of(2026, 5, 9)
        assertTrue(message("Learn Japanese", progress = weekly.progress(saturday, emptyList())).contains("ends tomorrow"))
        val complete = weekly.copy(count = 1).progress(today, listOf(today))
        assertNull(reminderMessage("Learn Japanese", "", "", morning, complete, 0))
    }

    @Test fun successfulPriorMessageIsAvoidedWithTheSameInputsAndSlot() {
        val first = message("Practice photography")
        assertEquals(first, message("Practice photography"))
        val second = message("Practice photography", last = first)
        assertNotEquals(first, second)
        assertTrue(second.contains("photo"))
        assertEquals(first, message("Practice photography", last = second))
        assertNotEquals(first, message("Practice photography", variant = 1))
        assertNotEquals(message(), message(last = message()))
    }
}
