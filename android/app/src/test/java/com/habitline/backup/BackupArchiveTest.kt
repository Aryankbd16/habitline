package com.habitline.backup

import com.google.gson.JsonParser
import com.habitline.data.HabitCompletion
import com.habitline.data.LocalGoal
import com.habitline.data.LocalHabit
import com.habitline.data.MilestoneRules
import com.habitline.data.GoalHabit
import com.habitline.data.ProgressRecords
import com.habitline.data.ScheduleRevision
import com.habitline.data.TargetProgressCalculator
import com.habitline.data.TrackerSnapshot
import com.habitline.data.XpEvent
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

    @Test fun historicalAwardsUseExplicitProvenanceWithoutChangingProgressOrXp() {
        val habit = LocalHabit("habit", "owner", "Reading", "R", "2026-01-01", "2026-01-01")
        val date = LocalDate.parse("2026-01-07")
        val local = HabitCompletion("local", habit.id, date.toString(), null, 2.0, null)
        val imported = (1..6).map { day ->
            HabitCompletion("saved-$day", habit.id, "2026-01-0$day", null, 2.0, null)
        }
        val importedAward = XpEvent("award", "owner", "reversed", habit.id, "2026-01-01", "award", 100, "2026-01-01")
        val reversal = importedAward.copy(id = "reverse", kind = "reverse", amount = -100)
        val goal = LocalGoal("goal", "owner", "Read", "", 1, "2026-01-01", null, null)
        val snapshot = TrackerSnapshot(
            listOf(habit), listOf(ScheduleRevision("revision", habit.id, "2026-01-01", "2026-01-01", 127, 2.0)),
            imported + local, emptyMap(), date, progress = ProgressRecords(goals = listOf(goal),
                goalHabits = listOf(GoalHabit("link", goal.id, habit.id)), events = listOf(importedAward, reversal))
        )
        val rules = MilestoneRules(snapshot)
        val before = rules.existingRecords(emptySet())
        assertTrue(before.any { it.kind == "level" })
        assertTrue(before.any { it.kind == "habit-7" })
        assertTrue(before.any { it.kind == "streak-7" })
        val provenImported = imported.mapTo(mutableSetOf("reversed")) { it.id }
        val backfilled = rules.existingRecords(provenImported)
        assertEquals(listOf("goal-target"), backfilled.map { it.kind })
        assertEquals(local.day, backfilled.single().day)
        assertEquals(7, TargetProgressCalculator(snapshot).goal(goal).value)
        assertEquals(listOf(importedAward, reversal), snapshot.progress.events)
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
