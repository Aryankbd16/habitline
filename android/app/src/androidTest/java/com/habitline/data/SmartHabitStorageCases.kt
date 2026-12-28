package com.habitline.data

import android.content.Context
import android.view.View.MeasureSpec
import android.view.ViewGroup
import android.widget.TextView
import androidx.room.Room
import androidx.room.withTransaction
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.google.gson.JsonParser
import com.habitline.R
import com.habitline.nativework.NativeIntents
import com.habitline.nativework.ReminderNotifications
import com.habitline.widget.IndividualHabitViews
import com.habitline.widget.IndividualWidgetSize
import com.habitline.widget.individualWidgetSize
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneOffset

// NativeCapabilitiesTest is selected by the existing API 26 CI run.
abstract class SmartHabitStorageCases {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val today = LocalDate.parse("2024-12-04")
    private val stamp = "2024-12-04T09:00:00Z"
    private val clock = Clock.fixed(Instant.parse(stamp), ZoneOffset.UTC)

    @Test fun actualV6SchemaMigratesWithoutChangingStoredHabitHistoryXpOrWidget() = runBlocking {
        val name = "migration-${uuid()}"
        val schema = instrumentation.context.assets.open("com.habitline.data.TrackerDatabase/6.json")
            .bufferedReader().use { JsonParser.parseReader(it).asJsonObject.getAsJsonObject("database") }
        val factory = FrameworkSQLiteOpenHelperFactory()
        val configuration = SupportSQLiteOpenHelper.Configuration.builder(context).name(name)
            .callback(object : SupportSQLiteOpenHelper.Callback(6) {
                override fun onCreate(db: SupportSQLiteDatabase) {
                    for (entity in schema.getAsJsonArray("entities")) {
                        val table = entity.asJsonObject
                        db.execSQL(table.get("createSql").asString.replace("\${TABLE_NAME}", table.get("tableName").asString))
                        for (index in table.getAsJsonArray("indices")) {
                            db.execSQL(index.asJsonObject.get("createSql").asString
                                .replace("\${TABLE_NAME}", table.get("tableName").asString))
                        }
                    }
                    schema.getAsJsonArray("setupQueries").forEach { db.execSQL(it.asString) }
                    db.execSQL("INSERT INTO profiles VALUES ('p', 'Existing profile', '$stamp', NULL)")
                    db.execSQL("INSERT INTO habits VALUES ('h', 'p', 'Existing habit', '⭐', '$stamp', '$stamp', '', 'Study', 'medium', NULL, 10, '08:00,19:00', NULL)")
                    db.execSQL("INSERT INTO schedule_revisions VALUES ('s', 'h', '$today', '$today', 42, 5, 0)")
                    db.execSQL("INSERT INTO completions VALUES ('c', 'h', '$today', '$stamp', 5, 10, NULL)")
                    db.execSQL("INSERT INTO xp_events VALUES ('e', 'p', 'c', 'h', '$today', 'award', 10, '$stamp')")
                    db.execSQL("INSERT INTO widget_bindings VALUES (81, 'h')")
                    db.execSQL("INSERT INTO preferences VALUES ('r', 'p', 'reminder-weekdays/h', '42')")
                }
                override fun onUpgrade(db: SupportSQLiteDatabase, oldVersion: Int, newVersion: Int) = error("Unexpected fixture upgrade")
            }).build()
        try {
            factory.create(configuration).use { it.writableDatabase }
            val database = Room.databaseBuilder(context, TrackerDatabase::class.java, name).build()
            try {
                database.withTransaction {
                    val dao = database.tracker()
                    assertEquals(7, database.openHelper.readableDatabase.version)
                    assertEquals("Existing profile", dao.profile("p")?.displayName)
                    assertEquals("08:00,19:00", dao.habit("h")?.reminderTime)
                    assertEquals("42", dao.preference("p", "reminder-weekdays/h")?.value)
                    assertEquals(42, dao.latestSchedule("h")?.weekdayMask)
                    assertNull(dao.latestSchedule("h")?.frequency)
                    assertEquals("c", dao.completions().single().id)
                    assertEquals(10, database.progress().events("p").single().amount)
                    assertEquals("h", dao.boundHabit(81))
                }
            } finally {
                database.close()
            }
        } finally {
            context.deleteDatabase(name)
        }
    }

    @Test fun remindersAndIndependentWidgetTapsUseTheSameCompletionLedger() = runBlocking {
        val preferenceName = "smart-habits-${uuid()}"
        val preferences = context.getSharedPreferences(preferenceName, Context.MODE_PRIVATE)
        try {
            val database = Room.inMemoryDatabaseBuilder(context, TrackerDatabase::class.java).build()
            try {
                val repository = HabitRepository(context, database, clock, preferences) { ZoneOffset.UTC }
                val frequency = FrequencyTarget(FrequencyPeriod.WEEK, 1)
                val study = repository.addHabit(uuid(), HabitInput("Study", today, frequency = frequency))
                val reading = repository.addHabit(uuid(), HabitInput("Reading", today, frequency = frequency))
                val selections = mapOf(10 to study.id, 11 to reading.id)
                repository.saveReminder(study.id, ReminderSettings(LocalTime.of(8, 0), DAILY_MASK))
                val native = repository.nativeSnapshot()
                val ticket = requireNotNull(nextReminder(native.tracker, native.tracker.habits.first { it.id == study.id }, native.now, true))
                assertEquals(ticket, NativeIntents.readReminder(NativeIntents.reminderUri(ticket)))
                assertNotEquals(ReminderNotifications.tag(ticket), ReminderNotifications.tag(ticket.copy(habitId = reading.id)))
                assertFalse(repository.deliverSmartReminder(ticket) { _, _ -> false })
                assertTrue(repository.deliverSmartReminder(ticket) { _, message -> message.contains("0 of 1") })
                assertFalse(repository.deliverSmartReminder(ticket) { _, _ -> error("Duplicate delivery") })
                assertTrue(repository.completeFromReminder(ticket))
                assertFalse(repository.completeFromReminder(ticket))

                val mark = WidgetMark(11, reading.id, reading.id, today, true, individual = true)
                assertEquals(mark, NativeIntents.readWidgetMark(NativeIntents.widgetUri(mark)))
                assertFalse(repository.completeFromIndividualWidget(mark.copy(widget = 10)) { selections[10] })
                val results = coroutineScope {
                    List(8) { async { repository.completeFromIndividualWidget(mark) { selections[mark.widget] } } }.awaitAll()
                }
                assertEquals(1, results.count { it })
                val finished = repository.snapshot()
                assertEquals(2, finished.completions.size)
                assertEquals(20, finished.progress.events.sumOf { it.amount })
                assertTrue(finished.frequencyProgress(study.id)?.achieved == true)
                assertTrue(finished.frequencyProgress(reading.id)?.achieved == true)
                val reloaded = repository.nativeSnapshot()
                assertEquals(today.plusDays(5), nextReminder(reloaded.tracker,
                    reloaded.tracker.habits.first { it.id == study.id }, reloaded.now, true)?.day)

                repository.updateHabit(study.id, HabitInput("Study", today, frequency = frequency.copy(count = 2)))
                assertEquals(1, repository.snapshot().frequencyProgress(study.id)?.remaining)
                assertEquals(finished.completions, repository.snapshot().completions)
                repository.setCompleted(reading.id, today, false)
                assertEquals(10, repository.snapshot().progress.events.sumOf { it.amount })
            } finally {
                database.close()
            }
        } finally {
            context.deleteSharedPreferences(preferenceName)
        }
    }

    @Test fun contextualReminderHistoryPersistsAndIgnoresFailedPosts() = runBlocking {
        val name = "reminder-history-${uuid()}"
        val preferences = context.getSharedPreferences(name, Context.MODE_PRIVATE)
        fun open() = Room.databaseBuilder(context, TrackerDatabase::class.java, name).build()
        var db = open()
        try {
            fun repository(offset: Long) = HabitRepository(context, db,
                Clock.offset(clock, java.time.Duration.ofDays(offset)), preferences) { ZoneOffset.UTC }
            val habit = repository(0).addHabit(uuid(), HabitInput("Routine", today,
                description = "Practise guitar chords", category = "Other"))
            repository(0).saveReminder(habit.id, ReminderSettings(LocalTime.of(8, 0), DAILY_MASK))
            suspend fun ticket(repo: HabitRepository): ReminderTicket {
                val native = repo.nativeSnapshot()
                return requireNotNull(nextReminder(native.tracker, native.tracker.habits.single(), native.now, true))
            }
            var first = ""
            assertTrue(repository(0).deliverSmartReminder(ticket(repository(0))) { _, message ->
                first = message
                true
            })
            assertTrue(first.contains("piece"))
            db.close()
            db = open()
            val followingDay = repository(1)
            val next = ticket(followingDay)
            var second = ""
            assertFalse(followingDay.deliverSmartReminder(next) { _, message ->
                second = message
                false
            })
            assertNotEquals(first, second)
            assertTrue(second.contains("music"))
            assertTrue(followingDay.deliverSmartReminder(next) { _, message -> message == second })
            assertFalse(followingDay.deliverSmartReminder(next) { _, _ -> error("Duplicate delivery") })
            val thirdDay = repository(2)
            assertTrue(thirdDay.deliverSmartReminder(ticket(thirdDay)) { _, message -> message == first })
            thirdDay.deleteHabit(habit.id)
            db.withTransaction {
                val owner = db.tracker().migration()?.profileId ?: error("Missing profile")
                assertNull(db.tracker().preference(owner, "$REMINDER_LAST_MESSAGE/${habit.id}"))
            }
        } finally {
            db.close()
            context.deleteDatabase(name)
            context.deleteSharedPreferences(name)
        }
    }

    @Test fun independentRemoteViewsInflateAllThreeLayoutsAndShowSixCalendarRows() {
        val first = LocalHabit("study", "p", "Study Java", "⭐", stamp, stamp)
        val second = first.copy(id = "read", name = "Reading")
        val revisions = listOf(first, second).map { habit ->
            ScheduleRevision(habit.id, habit.id, "2024-12-01", "2024-12-01", DAILY_MASK, 10.0)
        }
        val mark = HabitCompletion("c", first.id, "2024-12-02", stamp, 10.0, 10)
        val state = TrackerSnapshot(listOf(first, second), revisions, listOf(mark), emptyMap(), today)
        assertEquals(IndividualWidgetSize.MINIMAL, individualWidgetSize(120f, 60f))
        assertEquals(IndividualWidgetSize.COMPACT, individualWidgetSize(168f, 60f))
        assertEquals(IndividualWidgetSize.COMPACT, individualWidgetSize(65f, 170f))
        assertEquals(IndividualWidgetSize.MONTH, individualWidgetSize(180f, 180f))
        val renderer = IndividualHabitViews(context)
        instrumentation.runOnMainSync {
            val parent = android.widget.FrameLayout(context)
            for (size in IndividualWidgetSize.entries) {
                val javaView = renderer.views(10, first.id, state, NativeIntents.app(context), size).apply(context, parent)
                val readingView = renderer.views(11, second.id, state, NativeIntents.app(context), size).apply(context, parent)
                assertEquals(first.name, javaView.findViewById<TextView>(R.id.focus_name).text.toString())
                assertEquals(second.name, readingView.findViewById<TextView>(R.id.focus_name).text.toString())
                if (size == IndividualWidgetSize.MONTH) {
                    val px = (180 * context.resources.displayMetrics.density).toInt()
                    val dimension = MeasureSpec.makeMeasureSpec(px, MeasureSpec.EXACTLY)
                    javaView.measure(dimension, dimension)
                    javaView.layout(0, 0, px, px)
                    val calendar = javaView.findViewById<ViewGroup>(R.id.individual_calendar)
                    assertEquals(7, calendar.childCount)
                    val cells = (1..6).flatMap { row ->
                        val week = calendar.getChildAt(row) as ViewGroup
                        (0..6).map { week.getChildAt(it) as TextView }
                    }
                    assertEquals((1..31).map(Int::toString), cells.map { it.text.toString() }.filter(String::isNotEmpty))
                    assertTrue(cells.filter { it.text.isNotEmpty() }.all { cell ->
                        cell.layout.lineCount == 1 && cell.layout.height <= cell.height && cell.layout.getEllipsisCount(0) == 0
                    })
                    assertTrue(cells.single { it.text.toString() == today.dayOfMonth.toString() }.hasOnClickListeners())
                }
            }
            val narrow = renderer.views(11, second.id, state, NativeIntents.app(context), IndividualWidgetSize.COMPACT, narrow = true)
                .apply(context, parent)
            assertEquals(second.name, narrow.findViewById<TextView>(R.id.focus_name).text.toString())
            assertTrue(narrow.findViewById<TextView>(R.id.focus_name).hasOnClickListeners())
            assertTrue(narrow.findViewById<android.view.View>(R.id.individual_check).hasOnClickListeners())
        }
    }
}
