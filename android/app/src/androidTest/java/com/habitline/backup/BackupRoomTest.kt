package com.habitline.backup

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.gson.JsonParser
import com.habitline.data.Deletion
import com.habitline.data.GoalHabit
import com.habitline.data.HabitRepository
import com.habitline.data.HabitCompletion
import com.habitline.data.LocalHabit
import com.habitline.data.LocalGoal
import com.habitline.data.LocalProfile
import com.habitline.data.Milestone
import com.habitline.data.TargetProgressCalculator
import com.habitline.data.ProfilePreference
import com.habitline.data.ReminderTicket
import com.habitline.data.ScheduleRevision
import com.habitline.data.StorageMigration
import com.habitline.data.TrackerDatabase
import com.habitline.data.WidgetBinding
import com.habitline.data.WidgetMark
import com.habitline.data.XpEvent
import com.habitline.data.eventId
import com.habitline.data.uuid
import com.habitline.nativework.NativeIntents
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.time.Clock
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset

@RunWith(AndroidJUnit4::class)
class BackupRoomTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val stamp = "2026-01-01T00:00:00Z"
    private fun db() = Room.inMemoryDatabaseBuilder(context, TrackerDatabase::class.java).build()
    private fun root() = File(context.noBackupFilesDir, uuid())
    private suspend fun profile(db: TrackerDatabase): String = db.withTransaction {
        val owner = uuid()
        db.tracker().insert(LocalProfile(owner, "Fixture", stamp))
        db.tracker().insert(StorageMigration("shared-prefs-v1", owner, stamp, null))
        owner
    }

    private fun habit(db: TrackerDatabase, owner: String, name: String, habit: String = uuid()): String {
        db.tracker().insert(LocalHabit(habit, owner, name, "R", stamp, stamp))
        db.tracker().insert(ScheduleRevision(uuid(), habit, "2026-01-01", "2026-01-01", 127, 3.5))
        return habit
    }

    @Test fun opensThePinnedStageERoomSchemaAndExportsItsExistingData(): Unit = runBlocking {
        val name = "stage-e-backup-${uuid()}.db"
        val owner = uuid()
        val id = uuid()
        val marker = uuid()
        val asset = InstrumentationRegistry.getInstrumentation().context.assets
        val fixture = asset.open("com.habitline.data.TrackerDatabase/1.json").reader().use {
            JsonParser.parseReader(it).asJsonObject.getAsJsonObject("database")
        }
        context.openOrCreateDatabase(name, Context.MODE_PRIVATE, null).use { sqlite ->
            for (entity in fixture.array("entities")) {
                val table = entity.asJsonObject
                val tableName = table.text("tableName")
                sqlite.execSQL(table.text("createSql").replace("\${TABLE_NAME}", tableName))
                for (index in table.array("indices")) {
                    sqlite.execSQL(index.asJsonObject.text("createSql").replace("\${TABLE_NAME}", tableName))
                }
            }
            fixture.array("setupQueries").forEach { sqlite.execSQL(it.asString) }
            sqlite.version = 1
            sqlite.execSQL("INSERT INTO profiles VALUES (?,?,?,NULL)", arrayOf(owner, "Stage E", stamp))
            sqlite.execSQL("INSERT INTO storage_migrations VALUES ('shared-prefs-v1',?,?,NULL)", arrayOf(owner, stamp))
            sqlite.execSQL("INSERT INTO habits (id,profileId,name,icon,createdAt,updatedAt,description,category,priority,difficulty,xpValue,reminderTime) " +
                "VALUES (?,?, 'Prior habit','R',?,?,'','General','medium',NULL,10,'09:15')", arrayOf(id, owner, stamp, stamp))
            sqlite.execSQL("INSERT INTO schedule_revisions VALUES (?,?, '2026-01-01','2026-01-01',127,2.75,0)", arrayOf(uuid(), id))
            sqlite.execSQL("INSERT INTO completions VALUES (?,?, '2026-01-02',NULL,2.75,NULL)", arrayOf(marker, id))
        }
        val upgraded = Room.databaseBuilder(context, TrackerDatabase::class.java, name).build()
        try {
            val rows = BackupArchive.unpack(BackupStore(upgraded, root()).export()).records
            assertEquals("09:15", rows.single { it.type == "habit" }.data.optional("reminderTime"))
            val saved = rows.single { it.type == "completion" }.data
            assertEquals(marker, saved.text("id"))
            assertNull(saved.optional("at"))
            assertNull(saved.optionalInt("xp"))
            assertEquals(2.75, saved.get("points").asDouble, 0.0)
        } finally {
            upgraded.close()
            context.deleteDatabase(name)
        }
    }

    @Test fun roomV1MergeAndReplayPreserveUntrackedCompletionAndLedger(): Unit = runBlocking {
        val source = db()
        val destination = db()
        val root = root()
        try {
            val owner = profile(source)
            val recipient = profile(destination)
            val habitId = "laptop:imported-habit.1"
            val mark = "laptop:completion-2"
            val expiredMark = uuid()
            source.withTransaction {
                val id = habit(source, owner, "Original history", habitId)
                source.tracker().insert(HabitCompletion(mark, id, "2026-01-02", null, 3.5, null))
                source.tracker().insert(XpEvent(eventId("$expiredMark/award"), owner, expiredMark, id, "2026-01-01", "award", 7, stamp))
                source.tracker().insert(XpEvent(eventId("$expiredMark/reverse"), owner, expiredMark, id, "2026-01-01", "reverse", -7, stamp))
                source.tracker().insert(Deletion(uuid(), owner, "completion", expiredMark, stamp))
            }
            val archive = BackupStore(source, root).export()
            val store = BackupStore(destination, root)
            val failing = BackupStore(destination, root) { if (it == "xp") error("injected merge interruption") }
            assertTrue(runCatching { failing.apply(archive, failing.preview(archive), false) }.isFailure)
            assertTrue(BackupArchive.unpack(store.export()).records.isEmpty())
            val initial = store.preview(archive)
            assertTrue(initial.canMerge)
            assertEquals(5, store.apply(archive, initial, false))
            val repeat = store.preview(archive)
            assertEquals(5, repeat.matches)
            assertEquals(0, store.apply(archive, repeat, false))
            destination.withTransaction {
                val saved = destination.backup().completions(recipient).single()
                assertEquals(mark, saved.id)
                assertNull(saved.completedAt)
                assertNull(saved.xpEarned)
                assertEquals(3.5, saved.pointsEarned, 0.0)
                assertEquals(listOf("award", "reverse"), destination.progress().events(recipient).map { it.kind })
            }
            val reexported = BackupArchive.unpack(store.export()).records
            assertEquals(BackupArchive.unpack(archive).records, reexported.map { it.copy(origin = null) })
            assertTrue(reexported.all { it.origin?.text("installation") == owner })
            val day = LocalDate.parse("2026-01-02")
            val ticket = ReminderTicket(habitId, stamp, day, ZoneOffset.UTC, Instant.parse(stamp))
            assertEquals(ticket, NativeIntents.readReminder(NativeIntents.reminderUri(ticket)))
            val undo = WidgetMark(77, habitId, habitId, day, false, mark)
            assertEquals(undo, NativeIntents.readWidgetMark(NativeIntents.widgetUri(undo)))
            assertNull(NativeIntents.readWidgetMark(NativeIntents.widgetUri(undo.copy(habit = "invalid/id"))))
        } finally {
            source.close()
            destination.close()
            root.deleteRecursively()
        }
    }

    @Test fun pagedPortableMergeRollsBackAtStagingAndApply(): Unit = runBlocking {
        val filename = "portable-pages-${uuid()}.db"
        val destination = Room.databaseBuilder(context,TrackerDatabase::class.java,filename).build()
        val root = root()
        try {
            val owner = profile(destination)
            destination.withTransaction {
                destination.progress().insertMilestones(listOf(Milestone(uuid(),owner,"level","2","Existing claim","","2026-01-01")))
            }
            val source = jsonObject("platform" to "laptop","app" to "habitline-web","schema" to "sqlite-stage-f1",
                "installation" to "scale-fixture","profile" to "scale-fixture","xpStep" to 100)
            val records = List(80) {
                BackupRecord("milestone",jsonObject("kind" to "goal-target","subject" to "goal-$it",
                    "title" to "Claim $it","description" to "","day" to "2026-01-03"))
            }
            val archive = BackupArchive.pack(source,records,stamp)
            var interrupt: String? = null
            val store = BackupStore(destination,root) { if (it == interrupt) error("Interrupted $it") }
            val preview = store.preview(archive)
            assertEquals(80,preview.additions)
            for (phase in listOf("stage","apply-page")) {
                interrupt = phase
                assertTrue(runCatching { store.apply(archive,preview,false) }.isFailure)
                destination.withTransaction {
                    assertEquals("2026-01-01",destination.progress().milestones(owner).single().earnedOn)
                    destination.openHelper.writableDatabase.query("SELECT 1 FROM portable_work LIMIT 1").use {
                        assertFalse(it.moveToFirst())
                    }
                }
            }
            interrupt = null
            assertEquals(80,store.apply(archive,preview,false))
            assertEquals(80,store.preview(archive).matches)
            destination.withTransaction {
                assertEquals(81,destination.progress().milestones(owner).size)
                destination.openHelper.writableDatabase.query("PRAGMA foreign_key_check").use { assertFalse(it.moveToFirst()) }
            }
        } finally {
            destination.close()
            context.deleteDatabase(filename)
        }
    }

    @Test fun importedHistorySkipsMilestoneBackfillAcrossMergeAndReplacement(): Unit = runBlocking {
        val source = db()
        val destination = db()
        val root = root()
        try {
            val sender = profile(source)
            val owner = profile(destination)
            val historical = uuid()
            val reversed = uuid()
            val alreadyMet = uuid()
            val nextMark = uuid()
            val habitId = source.withTransaction {
                val id = habit(source, sender, "Portable history")
                for ((goalId, target) in listOf(alreadyMet to 1, nextMark to 2)) {
                    source.progress().insert(LocalGoal(goalId, sender, "Goal", "", target, "2026-01-01", null, null))
                    source.progress().insert(listOf(GoalHabit(uuid(), goalId, id)))
                }
                source.tracker().insert(HabitCompletion(historical, id, "2026-01-02", null, 3.5, null))
                source.tracker().insert(XpEvent(eventId("$reversed/award"), sender, reversed, id, "2026-01-01", "award", 100, stamp))
                source.tracker().insert(XpEvent(eventId("$reversed/reverse"), sender, reversed, id, "2026-01-01", "reverse", -100, stamp))
                source.progress().insertMilestones(listOf(Milestone(uuid(), sender, "habit-7", id,
                    "Earlier claim", "Original description", "2025-12-28")))
                id
            }

            val instant = Instant.parse("2026-01-03T12:00:00Z")
            val repository = HabitRepository(context, destination, Clock.fixed(instant, ZoneOffset.UTC)) { ZoneOffset.UTC }
            val archive = BackupStore(source, root).export()
            val store = BackupStore(destination, root)
            store.apply(archive, store.preview(archive), false)
            assertEquals(0, store.apply(archive, store.preview(archive), false))
            val original = BackupArchive.unpack(store.export())
            val claim = original.records.single { it.type == "milestone" }
            assertEquals(sender, claim.origin?.text("profile"))
            assertEquals("2025-12-28", claim.data.text("day"))
            val events = destination.withTransaction {
                assertEquals(setOf(historical, reversed), destination.backup().importedCompletionIds(owner).toSet())
                // Earlier F1 persisted foreign origin for completions and ledger events.
                for (id in listOf(historical, reversed)) {
                    destination.tracker().deletePreference(owner, "backup/imported-completion/$id")
                }
                assertEquals(setOf(historical, reversed), destination.backup().importedCompletionIds(owner).toSet())
                destination.progress().events(owner)
            }
            val savedClaim = destination.withTransaction { destination.progress().milestones(owner).single() }

            suspend fun verifyRead() {
                val snapshot = repository.snapshot()
                assertEquals(listOf(savedClaim), snapshot.progress.milestones)
                assertEquals(events, snapshot.progress.events)
                assertEquals(1, TargetProgressCalculator(snapshot).goal(snapshot.progress.goals.single { it.id == alreadyMet }).value)
                assertEquals(snapshot, repository.snapshot())
            }
            verifyRead()

            val manifestSource = original.manifest.getAsJsonObject("source")
            val changed = claim.data.deepCopy().apply { addProperty("day", "2026-01-02") }
            val conflicting = BackupArchive.pack(manifestSource, original.records.map {
                if (it.type == "milestone") it.copy(data = changed) else it
            })
            assertFalse(store.preview(conflicting).canMerge)
            assertFalse(store.preview(conflicting).canReplace)

            val replacement = BackupArchive.pack(manifestSource, original.records.filter { it.type != "milestone" })
            assertEquals(0, store.preview(replacement).removals)
            store.apply(replacement, store.preview(replacement), true)
            destination.withTransaction { destination.tracker().deletePreference(owner, "awards-backfilled-stage-d") }
            verifyRead()
            assertEquals(claim, BackupArchive.unpack(store.export()).records.single { it.type == "milestone" })

            val today = instant.atZone(ZoneOffset.UTC).toLocalDate()
            repository.setCompleted(habitId, today, true)
            val after = repository.snapshot()
            assertEquals(today.toString(), after.progress.milestones.single { it.subjectId == nextMark }.earnedOn)
            assertTrue(savedClaim in after.progress.milestones)
            assertEquals(events, after.progress.events.dropLast(1))
            assertEquals("award", after.progress.events.last().kind)
        } finally {
            source.close()
            destination.close()
            root.deleteRecursively()
        }
    }

    @Test fun stalePreviewProtectedRowsAndForcedWriteFailureCannotEraseTracker(): Unit = runBlocking {
        val db = db()
        val root = root()
        try {
            val owner = profile(db)
            val kept = db.withTransaction { habit(db, owner, "Before") }
            val store = BackupStore(db, root)
            val baseline = BackupArchive.unpack(store.export())
            val source = baseline.manifest.getAsJsonObject("source")
            val empty = BackupArchive.pack(source, emptyList())
            val delete = BackupRecord("delete", jsonObject("entity" to "habit", "id" to kept, "at" to stamp))
            val conflictingDeletion = BackupArchive.pack(source, listOf(delete))
            val deletionPreview = store.preview(conflictingDeletion)
            assertFalse(deletionPreview.canReplace)
            assertTrue(deletionPreview.blocked.any { it.contains("deletion record conflicts") })
            assertTrue(runCatching { store.apply(conflictingDeletion, deletionPreview, true) }.isFailure)
            val stale = store.preview(empty)
            db.withTransaction {
                db.tracker().insert(WidgetBinding(77, kept))
                db.tracker().save(ProfilePreference(uuid(), owner, "reminder-action/$kept", "2026-01-01"))
            }
            assertTrue(runCatching { store.apply(empty, stale, true) }.isFailure)
            assertFalse(store.preview(empty).canReplace)
            db.withTransaction { db.tracker().clearWidget(77) }
            val badLocation = root()
            check(badLocation.createNewFile())
            try {
                val unavailable = BackupStore(db, badLocation)
                assertTrue(runCatching { unavailable.apply(empty, unavailable.preview(empty), true) }.isFailure)
                assertEquals(baseline.records, BackupArchive.unpack(store.export()).records)
            } finally { badLocation.delete() }
            val failing = BackupStore(db, root) { if (it == "completion") error("injected write failure") }
            assertTrue(runCatching { failing.apply(empty, failing.preview(empty), true) }.exceptionOrNull()?.message.orEmpty()
                .contains("injected write failure"))
            assertEquals(baseline.records, BackupArchive.unpack(store.export()).records)
            assertTrue(runCatching { store.recovery() }.isFailure)
            store.apply(empty, store.preview(empty), true)
            assertTrue(BackupArchive.unpack(store.export()).records.isEmpty())
            val recovery = store.recovery()
            assertEquals(baseline.records, BackupArchive.unpack(recovery).records)
            store.apply(recovery, store.preview(recovery), true)
            assertEquals(baseline.records, BackupArchive.unpack(store.export()).records)
            db.withTransaction { assertNotNull(db.tracker().preference(owner, "reminder-action/$kept")) }
        } finally {
            db.close()
            root.deleteRecursively()
        }
    }
}
