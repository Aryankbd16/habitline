package com.habitline.backup

import android.system.Os
import android.system.OsConstants
import androidx.room.withTransaction
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.habitline.data.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream

internal data class BackupPreview(
    val source: String, val exportedAt: String, val counts: Map<String, Int>,
    val additions: Int, val matches: Int, val removals: Int, val conflicts: List<String>,
    val blocked: List<String>, val protectedRemovals: Int, val fingerprint: String, val mergeIssue: String?
) {
    val canMerge get() = conflicts.isEmpty() && blocked.isEmpty() && mergeIssue == null
    val canReplace get() = protectedRemovals == 0 && blocked.isEmpty()
}

internal class BackupStore(
    private val db: TrackerDatabase,
    private val recoveryDirectory: File,
    private val checkpoint: (String) -> Unit = {}
) {
    private val tracker = db.tracker()
    private val dao = db.backup()
    private val progress = db.progress()
    private data class Snapshot(val owner: String, val records: List<BackupRecord>, val protectedIds: List<String>)
    private data class Inspection(val preview: BackupPreview, val additions: List<BackupRecord>)
    private fun owner() = requireNotNull(tracker.migration()?.profileId) { "Open Habitline before managing backups." }
    private fun source(owner: String) = jsonObject("platform" to "android", "app" to "com.habitline",
        "schema" to "room-1", "installation" to owner, "profile" to owner, "xpStep" to DEFAULT_XP_LEVEL_STEP)

    private fun save(owner: String, key: String, value: String) {
        tracker.save(ProfilePreference(eventId("preference/$owner/$key"), owner, key, value))
    }

    private fun snapshot(): Snapshot {
        val owner = owner()
        val metadata = dao.metadata(owner).associate { it.key to it.value }
        val preferences = tracker.preferences(owner).associate { it.key to it.value }
        fun provenance(key: String) =
            metadata["backup/provenance/$key"]?.let { JsonParser.parseString(it).asJsonObject } ?: JsonObject()
        val schedules = dao.revisions(owner).groupBy { it.habitId }
        val goals = progress.goalHabits(owner).groupBy { it.goalId }
        val challenges = progress.challengeHabits(owner).groupBy { it.challengeId }
        val rows = buildList {
            fun add(type: String, vararg fields: Pair<String, Any?>) {
                add(BackupRecord(type, jsonObject(*fields)))
            }
            for (habit in dao.habits(owner)) {
                val extra = provenance("habit/${habit.id}")
                val flavors = extra.getAsJsonObject("frequencies")
                val revisions = schedules[habit.id].orEmpty().mapIndexed { i, row ->
                    val from = row.effectiveFrom.takeUnless { i == 0 && it == EARLIEST && extra.get("unbounded")?.asBoolean == true }
                    val flavor = flavors?.optional(row.id)
                    jsonObject("id" to row.id, "from" to from, "start" to row.startDate, "days" to row.weekdayMask,
                        "frequency" to if (row.weekdayMask == 127 && flavor != "weekly") "daily" else "weekly",
                        "points" to row.points, "archived" to row.archived)
                }
                val icon = habit.icon.takeUnless { it == DEFAULT_ICON && extra.get("unknownIcon")?.asBoolean == true }
                val updated = habit.updatedAt.takeUnless { extra.optional("unknownUpdatedAt") == it }
                add("habit", "id" to habit.id, "name" to habit.name, "description" to habit.description,
                    "category" to habit.category, "icon" to icon, "priority" to habit.priority,
                    "difficulty" to habit.difficulty, "habitType" to extra.optional("habitType"),
                    "createdAt" to habit.createdAt, "updatedAt" to updated, "reward" to habit.xpValue,
                    "reminderTime" to habit.reminderTime,
                    "reminderDays" to if (habit.reminderTime != null) preferences["reminder-weekdays/${habit.id}"]?.toIntOrNull() else null,
                    "revisions" to jsonArray(revisions))
            }
            for (mark in dao.completions(owner)) {
                add("completion", "id" to mark.id, "habit" to mark.habitId, "day" to mark.day,
                    "at" to mark.completedAt, "points" to mark.pointsEarned, "xp" to mark.xpEarned)
            }
            for (link in dao.links(owner)) {
                val (first, second) = listOf(link.habitId, link.relatedHabitId).sorted()
                add("link", "id" to link.id, "first" to first, "second" to second, "kind" to link.kind,
                    "createdAt" to provenance("link/${link.id}").optional("createdAt"))
            }
            for (goal in progress.goals(owner).sortedBy { it.id }) {
                val habits = goals[goal.id].orEmpty().map { it.habitId }.sorted().map(::JsonPrimitive)
                add("goal", "id" to goal.id, "title" to goal.title, "description" to goal.description,
                    "target" to goal.target, "start" to goal.startDate, "end" to goal.targetDate,
                    "archivedOn" to goal.archivedOn, "habits" to jsonArray(habits),
                    "createdAt" to provenance("goal/${goal.id}").optional("createdAt"))
            }
            for (challenge in progress.challenges(owner).sortedBy { it.id }) {
                val habits = challenges[challenge.id].orEmpty().map { it.habitId }.sorted().map(::JsonPrimitive)
                add("challenge", "id" to challenge.id, "title" to challenge.title, "description" to challenge.description,
                    "target" to challenge.target, "start" to challenge.startDate, "end" to challenge.endDate,
                    "archivedOn" to challenge.archivedOn, "habits" to jsonArray(habits), "mode" to challenge.kind)
            }
            for (event in progress.events(owner)) add("xp", "completion" to event.completionId, "habit" to event.habitId,
                "day" to event.day, "kind" to event.kind, "amount" to event.amount, "at" to event.at)
            for (item in progress.milestones(owner).sortedWith(compareBy({ it.kind }, { it.subjectId }))) {
                add("milestone", "kind" to item.kind, "subject" to item.subjectId, "title" to item.title,
                    "description" to item.description, "day" to item.earnedOn)
            }
            for (deletion in dao.deletions(owner)) add("delete", "entity" to deletion.entity, "id" to deletion.entityId, "at" to deletion.deletedAt)
        }
        val withOrigin = rows.map { row ->
            row.copy(origin = metadata["backup/origin/" + row.key]?.let { JsonParser.parseString(it).asJsonObject })
        }
        return Snapshot(owner, withOrigin, dao.protectedHabits(owner))
    }

    private fun currentFingerprint(archive: ByteArray, live: Snapshot): String {
        val state = jsonObject("file" to digest(archive), "profile" to live.owner,
            "rows" to jsonArray(live.records.map(BackupRecord::json)), "protected" to jsonArray(live.protectedIds.map(::JsonPrimitive)))
        return digest(state.toString().toByteArray())
    }

    private fun ownerFor(type: String, id: String): String? = when (type) {
        "habit" -> tracker.habit(id)?.profileId
        "completion" -> dao.completionOwner(id)
        "link" -> dao.linkOwner(id)
        "goal" -> dao.goalOwner(id)
        "challenge" -> dao.challengeOwner(id)
        "xp" -> dao.xpOwner(id)
        else -> null
    }

    private fun inspect(archive: ByteArray, backup: BackupContents, live: Snapshot): Inspection {
        val current = live.records.associateBy { it.key }
        val occurrence = live.records.associateBy { it.occurrence }
        val incoming = backup.records.associateBy { it.key }
        val revisionHabits = live.records.filter { it.type == "habit" }.flatMap { row ->
            row.data.array("revisions").map { it.asJsonObject.text("id") to row.data.text("id") }
        }.toMap()
        val additions = mutableListOf<BackupRecord>()
        val conflicts = mutableListOf<String>()
        val blocked = mutableListOf<String>()
        var matches = 0
        val manifestSource = backup.manifest.getAsJsonObject("source")
        val localOrigin = originOf(source(live.owner))
        val archiveOrigin = originOf(manifestSource)
        for (row in backup.records) {
            val (type, d) = row
            val existing = current[row.key] ?: occurrence[row.occurrence]
            if (existing != null && existing.key == row.key && existing.data == d &&
                (existing.origin ?: localOrigin) == (row.origin ?: archiveOrigin)) { matches++; continue }
            if (type == "milestone" && existing != null) {
                blocked += "An earned milestone differs from the saved claim."
                continue
            }
            val belongsTo = when (type) {
                "xp" -> ownerFor(type, d.text("completion"))
                "delete" -> ownerFor(d.text("entity"), d.text("id"))
                else -> d.optional("id")?.let { ownerFor(type, it) }
            }
            if (belongsTo != null && belongsTo != live.owner) {
                blocked += "$type key is already reserved."
                continue
            }
            if (type == "habit") {
                for (entry in d.array("revisions")) {
                    val revision = entry.asJsonObject.text("id")
                    val other = revisionHabits[revision]
                    if (other != null && other != d.text("id") || dao.revisionOwner(revision)?.let { it != live.owner } == true) {
                        blocked += "A schedule revision key is already reserved."
                    }
                }
                val revisions = d.array("revisions")
                if (revisions.size() > 1 && revisions[0].asJsonObject.optional("from") == null &&
                    revisions[1].asJsonObject.optional("from") == EARLIEST) {
                    blocked += "This initial schedule boundary cannot be represented on this phone."
                }
            }
            if (type == "completion" && d.get("points").isJsonNull) blocked += "A completion has no saved points. Its history cannot be restored safely on this version."
            if (type != "delete" && d.optional("id")?.let { current.containsKey("delete/$type/$it") } == true) {
                blocked += "$type ${d.text("id")} has local deletion history."
            } else if (type == "delete" && (existing != null || current.containsKey(d.text("entity") + "/" + d.text("id")))) {
                blocked += "A deletion record conflicts with retained history."
            } else if (existing != null) {
                conflicts += row.key
            } else additions += row
        }
        if (manifestSource.integer("xpStep") != DEFAULT_XP_LEVEL_STEP &&
            backup.records.any { it.type == "xp" || it.type == "milestone" }) blocked += "This backup has a different XP rules step."
        var mergeIssue: String? = null
        if (blocked.isEmpty() && conflicts.isEmpty()) {
            try { BackupArchive.pack(source(live.owner), live.records + additions) }
            catch (error: IllegalArgumentException) { mergeIssue = error.message ?: "The merged history cannot be represented." }
        }
        return Inspection(BackupPreview(manifestSource.text("platform"), backup.manifest.text("exportedAt"),
            BackupArchive.counts(backup.records), additions.size, matches,
            live.records.count { it.type != "delete" && it.type != "milestone" && it.key !in incoming }, conflicts, blocked.distinct(),
            live.protectedIds.count { "habit/$it" !in incoming }, currentFingerprint(archive, live), mergeIssue), additions)
    }

    suspend fun export(): ByteArray = withContext(Dispatchers.IO) {
        val live = db.withTransaction { snapshot() }
        BackupArchive.pack(source(live.owner), live.records)
    }

    suspend fun preview(archive: ByteArray): BackupPreview = withContext(Dispatchers.IO) {
        val backup = BackupArchive.unpack(archive)
        db.withTransaction { inspect(archive, backup, snapshot()).preview }
    }

    suspend fun apply(archive: ByteArray, confirmed: BackupPreview, replace: Boolean): Int = withContext(Dispatchers.IO) {
        val backup = BackupArchive.unpack(archive)
        val before = db.withTransaction {
            val live = snapshot()
            val preview = inspect(archive, backup, live).preview
            check(preview == confirmed) { "Backup preview changed. Review the file again." }
            check(if (replace) preview.canReplace else preview.canMerge) { "Resolve the reported backup conflicts first." }
            live
        }
        val preimage = if (replace) storeRecovery(before) else null
        try {
            db.withTransaction {
                val live = snapshot()
                val plan = inspect(archive, backup, live)
                check(plan.preview == confirmed) { "Backup preview changed. Review the file again." }
                if (replace) {
                    val image = requireNotNull(preimage)
                    save(live.owner, "backup/recovery", image.first.name)
                    save(live.owner, "backup/recovery/${image.first.name}", image.second)
                    checkpoint("preimage")
                    clearForReplacement(live, backup)
                }
                val savedClaims = live.records.filter { it.type == "milestone" }.mapTo(mutableSetOf()) { it.key }
                val rows = if (replace) backup.records.filter { it.type != "milestone" || it.key !in savedClaims }
                    else plan.additions
                write(live.owner, rows, originOf(backup.manifest.getAsJsonObject("source")), replace)
                BackupArchive.pack(source(live.owner), snapshot().records)
                checkpoint("commit")
                rows.size
            }
        } finally {
            if (preimage != null) withContext(NonCancellable + Dispatchers.IO) {
                val saved = db.withTransaction { tracker.preference(before.owner, "backup/recovery/${preimage.first.name}") != null }
                if (!saved) preimage.first.delete()
            }
        }
    }

    private fun storeRecovery(before: Snapshot): Pair<File, String> {
        val bytes = BackupArchive.pack(source(before.owner), before.records)
        val sha = digest(bytes)
        check(recoveryDirectory.isDirectory || recoveryDirectory.mkdirs()) { "Could not create recovery storage." }
        val file = File(recoveryDirectory, "${uuid()}.habitline")
        check(file.createNewFile())
        try {
            FileOutputStream(file).use { stream ->
                stream.write(bytes)
                stream.fd.sync()
            }
            val stored = file.inputStream().use(::readBackup)
            check(digest(stored) == sha) { "Recovery backup checksum differs." }
            BackupArchive.unpack(stored)
            syncDirectory(recoveryDirectory)
            syncDirectory(requireNotNull(recoveryDirectory.parentFile))
            return file to sha
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    private fun syncDirectory(directory: File) {
        val handle = Os.open(directory.absolutePath, OsConstants.O_RDONLY, 0)
        try { Os.fsync(handle) } finally { Os.close(handle) }
    }

    suspend fun recovery(): ByteArray = withContext(Dispatchers.IO) {
        val (name, expected) = db.withTransaction {
            val owner = owner()
            val name = checkNotNull(tracker.preference(owner, "backup/recovery")?.value) { "No tracker replacement recovery backup exists." }
            name to checkNotNull(tracker.preference(owner, "backup/recovery/$name")?.value) { "Recovery backup metadata is missing." }
        }
        check(Regex("[0-9a-f-]{36}\\.habitline").matches(name)) { "Invalid recovery backup identity." }
        val bytes = File(recoveryDirectory, name).inputStream().use(::readBackup)
        check(digest(bytes) == expected) { "Recovery backup checksum differs." }
        BackupArchive.unpack(bytes)
        bytes
    }

    private fun clearForReplacement(live: Snapshot, backup: BackupContents) {
        val owner = live.owner
        dao.clearCompletions(owner)
        dao.clearLinks(owner)
        dao.clearGoals(owner)
        dao.clearChallenges(owner)
        dao.clearXp(owner)
        dao.clearRevisions(owner)
        val retained = backup.records.filter { it.type == "habit" }.mapTo(mutableSetOf()) { it.data.text("id") }
        for ((type, d) in live.records) {
            if (type == "habit" && d.text("id") !in retained) {
                val id = d.text("id")
                tracker.deleteHabit(id)
                tracker.deletePreference(owner, "reminder-weekdays/$id")
            }
        }
        dao.clearProvenance(owner)
    }

    private fun write(owner: String, records: List<BackupRecord>, archiveOrigin: JsonObject, replace: Boolean) {
        val localOrigin = originOf(source(owner))
        val existingDeletes = dao.deletions(owner).mapTo(mutableSetOf()) { it.entity + "/" + it.entityId }
        for (type in BackupArchive.types) {
            for (row in records.filter { it.type == type }) {
                val d = row.data
                val origin = row.origin ?: archiveOrigin
                val originKey = "backup/origin/" + row.key
                if (origin == localOrigin) tracker.deletePreference(owner, originKey)
                else save(owner, originKey, origin.toString())
                when (type) {
                    "habit" -> writeHabit(owner, d, replace)
                    "completion" -> {
                        val id = d.text("id")
                        tracker.insert(HabitCompletion(id, d.text("habit"), d.text("day"), d.optional("at"),
                            d.get("points").asDouble, d.optionalInt("xp")))
                        save(owner, "backup/imported-completion/$id", "true")
                    }
                    "link" -> {
                        val (first, second) = listOf(d.text("first"), d.text("second")).sorted()
                        tracker.insert(HabitLink(d.text("id"), first, second, d.text("kind")))
                        save(owner, "backup/provenance/link/${d.text("id")}", jsonObject("createdAt" to d.optional("createdAt")).toString())
                    }
                    "goal" -> {
                        val id = d.text("id")
                        progress.insert(LocalGoal(id, owner, d.text("title"), d.text("description"), d.integer("target"),
                            d.text("start"), d.optional("end"), d.optional("archivedOn")))
                        progress.insert(d.array("habits").map { GoalHabit(eventId("goal/$id/${it.asString}"), id, it.asString) })
                        save(owner, "backup/provenance/goal/$id", jsonObject("createdAt" to d.optional("createdAt")).toString())
                    }
                    "challenge" -> {
                        val id = d.text("id")
                        progress.insert(PersonalChallenge(id, owner, d.text("title"), d.text("description"), d.text("mode"),
                            d.integer("target"), d.text("start"), d.text("end"), d.optional("archivedOn")))
                        progress.insertChallenges(d.array("habits").map { ChallengeHabit(eventId("challenge/$id/${it.asString}"), id, it.asString) })
                    }
                    "xp" -> {
                        val id = d.text("completion")
                        tracker.insert(XpEvent(eventId("$id/" + d.text("kind")), owner,
                            id, d.text("habit"), d.text("day"), d.text("kind"), d.integer("amount"), d.text("at")))
                        save(owner, "backup/imported-completion/$id", "true")
                    }
                    "milestone" -> {
                        val kind = d.text("kind")
                        val subject = d.text("subject")
                        progress.insertMilestones(listOf(Milestone(eventId("milestone/$owner/$kind/$subject"), owner, kind, subject,
                            d.text("title"), d.text("description"), d.text("day"))))
                    }
                    "delete" -> {
                        val entity = d.text("entity")
                        val id = d.text("id")
                        if (existingDeletes.add("$entity/$id")) tracker.insert(Deletion(uuid(), owner, entity, id, d.text("at")))
                    }
                }
            }
            checkpoint(type)
        }
    }

    private fun writeHabit(owner: String, d: JsonObject, replace: Boolean) {
        val id = d.text("id")
        val updated = d.optional("updatedAt") ?: d.text("createdAt")
        val habit = LocalHabit(id, owner, d.text("name"), d.optional("icon") ?: DEFAULT_ICON, d.text("createdAt"), updated,
            d.text("description"), d.text("category"), d.text("priority"), d.optional("difficulty"), d.integer("reward"), d.optional("reminderTime"))
        if (replace && tracker.habit(id)?.profileId == owner) tracker.update(habit) else tracker.insert(habit)
        val revisions = d.array("revisions").map { it.asJsonObject }
        for (r in revisions) tracker.insert(ScheduleRevision(r.text("id"), id, r.optional("from") ?: EARLIEST, r.text("start"),
            r.integer("days"), r.get("points").asDouble, r.bool("archived")))
        val flavor = jsonObject(*revisions.map { it.text("id") to it.text("frequency") }.toTypedArray())
        save(owner, "backup/provenance/habit/$id", jsonObject("habitType" to d.optional("habitType"),
            "unknownIcon" to (d.optional("icon") == null), "unknownUpdatedAt" to updated.takeIf { d.optional("updatedAt") == null },
            "unbounded" to (revisions.first().optional("from") == null), "frequencies" to flavor).toString())
        val weekdays = d.optionalInt("reminderDays")
        if (weekdays == null) tracker.deletePreference(owner, "reminder-weekdays/$id")
        else save(owner, "reminder-weekdays/$id", weekdays.toString())
    }

    private companion object {
        const val EARLIEST = "0001-01-01"
        const val DEFAULT_ICON = "⭐"
    }
}
