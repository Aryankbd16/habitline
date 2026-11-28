package com.habitline.backup

import com.google.gson.JsonParser
import com.habitline.data.HabitCompletion
import com.habitline.data.LocalGoal
import com.habitline.data.LocalHabit
import com.habitline.data.GoalHabit
import com.habitline.data.ProgressRecords
import com.habitline.data.ScheduleRevision
import com.habitline.data.TargetProgressCalculator
import com.habitline.data.TrackerSnapshot
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.time.LocalDate

class BackupArchiveTest {
    private fun fixture(name: String) = javaClass.classLoader!!.getResourceAsStream(name)!!.reader().use {
        JsonParser.parseReader(it).asJsonObject
    }

    @Test fun portableFixtureKeepsUnknownTimeAndRewardsUntracked() {
        val fixture = fixture("stage-f1-portable-v1.json")
        val records = fixture.array("records").map {
            val row = it.asJsonObject
            BackupRecord(row.text("type"), row.getAsJsonObject("data"))
        }
        val archive = BackupArchive.pack(fixture.getAsJsonObject("source"), records, fixture.text("exportedAt"))
        val decoded = BackupArchive.unpack(readBackup(ByteArrayInputStream(archive)))
        assertEquals(records, decoded.records)
        val mark = decoded.records.first { it.type == "completion" }
        assertNull(mark.data.optional("at"))
        assertNull(mark.data.optionalInt("xp"))
        assertEquals(1.25, mark.data.get("points").asDouble, 0.0)
        assertEquals(3, decoded.records.count { it.type == "xp" })
        assertEquals(fixture.optional("wireSha256"), digest(archive))
        assertThrows(IllegalArgumentException::class.java) { BackupArchive.unpack(archive.copyOf(archive.size - 1)) }
        archive[90] = (archive[90].toInt() xor 1).toByte()
        assertThrows(IllegalArgumentException::class.java) { BackupArchive.unpack(archive) }
        assertThrows(IllegalArgumentException::class.java) { BackupArchive.validate(records + records[2]) }
        assertThrows(IllegalArgumentException::class.java) { BackupArchive.validate(listOf(records[2])) }
    }

    @Test fun emptyAndLargeArchiveBoundaries() {
        val fixture = fixture("stage-f1-portable-v1.json")
        val source = fixture.getAsJsonObject("source")
        assertTrue(BackupArchive.unpack(BackupArchive.pack(source, emptyList())).records.isEmpty())
        val sample = fixture.array("records").map { it.asJsonObject }.first { it.text("type") == "milestone" }
        val records = (0 until 3500).map { index ->
            BackupRecord("milestone", sample.getAsJsonObject("data").deepCopy().apply { addProperty("subject", "synthetic-$index") })
        }
        assertEquals(3500, BackupArchive.unpack(BackupArchive.pack(source, records)).records.size)
        assertThrows(IllegalArgumentException::class.java) {
            readBackup(ByteArrayInputStream(ByteArray(BACKUP_LIMIT + 1)))
        }
    }

    @Test fun stageF1RetainsTheExistingAndroidGoalArchiveRule() {
        val f = fixture("stage-f1-goal-archive-review.json")
        val habit = f.text("habit")
        val goalId = f.text("goal")
        val start = f.text("start")
        val boundary = f.text("archivedOn")
        val goal = LocalGoal(goalId, "owner", "Boundary", "", f.integer("target"), start, null, null)
        val snapshot = TrackerSnapshot(
            listOf(LocalHabit(habit, "owner", "Read", "R", start, start)),
            listOf(ScheduleRevision("before", habit, start, start, 127, 2.0),
                ScheduleRevision("after", habit, boundary, start, 127, 2.0, true)),
            listOf(HabitCompletion("historic", habit, f.text("day"), null, 2.0, null)), emptyMap(),
            LocalDate.parse(f.text("today")), progress = ProgressRecords(goals = listOf(goal),
                goalHabits = listOf(GoalHabit("link", goalId, habit)))
        )
        assertEquals(f.getAsJsonObject("expected").integer("android"), TargetProgressCalculator(snapshot).goal(goal).value)
    }
}
