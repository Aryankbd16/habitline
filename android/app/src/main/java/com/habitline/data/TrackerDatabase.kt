package com.habitline.data

import android.content.Context
import androidx.room.AutoMigration
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import com.habitline.backup.BackupWorkRow
import com.habitline.sync.HeldReplicaMutation
import com.habitline.sync.ReplicaHead
import com.habitline.sync.ReplicaOutbox
import com.habitline.sync.ReplicaState
import com.habitline.sync.ReplicaProjectionRow

// Version 4 HH:mm values are valid one-element collections in version 5.
@androidx.room.RenameColumn(tableName = "habits", fromColumnName = "reminderTime", toColumnName = "reminderTimes")
class ReminderTimesMigration : androidx.room.migration.AutoMigrationSpec

@Database(
    entities = [
        LocalProfile::class,
        LocalHabit::class,
        ScheduleRevision::class,
        HabitCompletion::class,
        WidgetBinding::class,
        StorageMigration::class,
        XpEvent::class,
        HabitLink::class,
        LocalGoal::class,
        GoalHabit::class,
        Milestone::class,
        PersonalChallenge::class,
        ChallengeHabit::class,
        ProfilePreference::class,
        SocialCacheEntry::class,
        PendingMutation::class,
        Deletion::class,
        SyncCursor::class,
        ReplicaState::class,
        ReplicaOutbox::class,
        ReplicaHead::class,
        HeldReplicaMutation::class,
        ReplicaProjectionRow::class,
        BackupWorkRow::class
    ],
    version = 7,
    autoMigrations = [AutoMigration(from = 1, to = 2), AutoMigration(from = 2, to = 3), AutoMigration(from = 3, to = 4),
        AutoMigration(from = 4, to = 5, spec = ReminderTimesMigration::class), AutoMigration(from = 5, to = 6),
        AutoMigration(from = 6, to = 7)],
    exportSchema = true
)
abstract class TrackerDatabase : RoomDatabase() {
    abstract fun tracker(): TrackerDao
    abstract fun progress(): ProgressDao
    abstract fun backup(): BackupDao

    companion object {
        @Volatile private var instance: TrackerDatabase? = null

        fun open(context: Context): TrackerDatabase = instance ?: synchronized(this) {
            instance ?: Room.databaseBuilder(
                context.applicationContext, TrackerDatabase::class.java, "habitline.db"
            ).build().also { instance = it }
        }
    }
}
