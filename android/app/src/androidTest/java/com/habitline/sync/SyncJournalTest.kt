package com.habitline.sync

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.google.gson.JsonArray
import com.habitline.backup.BackupStore
import com.habitline.data.HabitRepository
import com.habitline.data.HabitInput
import com.habitline.data.LocalHabit
import com.habitline.data.LocalProfile
import com.habitline.data.StorageMigration
import com.habitline.data.TrackerDatabase
import java.time.LocalDate
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class SyncJournalTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val scope = SyncScope(id(), id(), id(), id())
    private val stamp = "2026-11-30T12:00:00Z"
    private fun id() = UUID.randomUUID().toString()
    private fun cursor(position: Int) = "$position." + "a".repeat(43)
    private inline fun <T> TrackerDatabase.closeAfter(block: (TrackerDatabase) -> T): T =
        try { block(this) } finally { close() }

    @Test fun locallyCommittedOutboxSurvivesReopenAndReceiptReplay(): Unit = runBlocking {
        val name = "sync-journal-${id()}.db"
        val recordId = id()
        try {
            val original = Room.databaseBuilder(context, TrackerDatabase::class.java, name).build().closeAfter { db ->
                val journal = SyncJournal(db)
                db.withTransaction {
                    db.tracker().insert(LocalProfile(scope.profile, "Phone", stamp))
                    db.tracker().insert(LocalHabit(recordId, scope.profile, "Old habit", "R", stamp, stamp))
                    journal.start(scope, cursor(0))
                }
                db.withTransaction {
                    db.tracker().deleteHabit(recordId)
                    journal.enqueue(scope, "habit", recordId, "delete", null, JsonArray())
                }
            }
            Room.databaseBuilder(context, TrackerDatabase::class.java, name).build().closeAfter { db ->
                val journal = SyncJournal(db)
                assertNull(db.withTransaction { db.tracker().habit(recordId) })
                assertEquals(original.operationId, journal.pending(scope).single().operationId)
                val receipt = SyncReceipt(original.operationId, "applied", 1)
                journal.acknowledgeUpload(scope, listOf(receipt))
                journal.acknowledgeUpload(scope, listOf(receipt))
                assertTrue(journal.pending(scope).isEmpty())
            }
        } finally {
            context.deleteDatabase(name)
        }
    }

    @Test fun interruptedPageRollsBackDomainWriteAndCheckpoint(): Unit = runBlocking {
        Room.inMemoryDatabaseBuilder(context, TrackerDatabase::class.java).build().closeAfter { db ->
            val journal = SyncJournal(db)
            val id = id()
            val remote = db.withTransaction {
                db.tracker().insert(LocalProfile(scope.profile, "Phone", stamp))
                db.tracker().insert(LocalHabit(id, scope.profile, "Offline habit", "R", stamp, stamp))
                val remoteScope = scope.copy(device = this@SyncJournalTest.id())
                journal.start(remoteScope, cursor(0))
                journal.start(scope, cursor(0))
                journal.enqueue(remoteScope, "habit", id, "delete", null, JsonArray())
            }
            val page = SyncPage(cursor(0), cursor(1), false, listOf(StreamMutation(1, 1, null, remote)))
            val failed = runCatching {
                journal.applyPage(scope, page) {
                    db.tracker().deleteHabit(it.id)
                    error("Interrupted after domain write")
                }
            }
            assertTrue(failed.isFailure)
            assertEquals(cursor(0), journal.checkpoint(scope)?.cursor)
            assertEquals(id, db.withTransaction { db.tracker().habit(id)?.id })
            journal.applyPage(scope, page) { db.tracker().deleteHabit(it.id) }
            journal.applyPage(scope, page) { error("Duplicate page attempted a write") }
            assertEquals(cursor(1), journal.checkpoint(scope)?.cursor)
            assertNull(db.withTransaction { db.tracker().habit(id) })
        }
    }

    @Test fun pagedCaptureAndRecoveryKeepEarlierOutbox(): Unit = runBlocking {
        Room.inMemoryDatabaseBuilder(context,TrackerDatabase::class.java).build().closeAfter { db ->
            val journal = SyncJournal(db)
            val backup = BackupStore(db,context.noBackupFilesDir)
            val projection = ReplicaProjection(db,backup)
            val repository = HabitRepository(context,db)
            db.withTransaction {
                db.tracker().insert(LocalProfile(scope.profile,"Phone",stamp))
                db.tracker().insert(StorageMigration("shared-prefs-v1",scope.profile,stamp,null))
            }
            repeat(17) { repository.addHabit(id(),HabitInput("Original $it",LocalDate.parse("2026-01-01"))) }
            db.withTransaction {
                journal.start(scope,cursor(0))
                projection.populate("draft")
                val first = projection.page("draft",ReplicaProjection.Position())
                assertEquals(PROJECTION_PAGE,first.size)
                val second = projection.page("draft",first.last().position)
                assertEquals(1,second.size)
                assertTrue(first.none { it.position == second.single().position })
                projection.discard("draft")
            }
            val capture = SyncCapture(db,backup)
            val failed = runCatching {
                capture.write {
                    db.openHelper.writableDatabase.execSQL("UPDATE habits SET name='Interrupted'")
                    error("Interrupted")
                }
            }
            assertTrue(failed.isFailure)
            assertEquals(0L,journal.pendingCount(scope))
            capture.write {
                db.openHelper.writableDatabase.execSQL("UPDATE habits SET name='Committed'")
            }
            assertEquals(17L,journal.pendingCount(scope))
            val recovery = scope.copy(session = id())
            db.withTransaction { journal.start(recovery,cursor(0)) }
            assertEquals(17L,journal.pendingCount(scope))
            assertEquals(0L,journal.pendingCount(recovery))
        }
    }
}
