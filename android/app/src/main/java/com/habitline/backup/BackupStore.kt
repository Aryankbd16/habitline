package com.habitline.backup

import android.system.Os
import android.system.OsConstants
import androidx.room.withTransaction
import androidx.sqlite.db.SimpleSQLiteQuery
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.habitline.data.*
import com.habitline.sync.SyncMutation
import com.habitline.sync.SyncCapture
import com.habitline.sync.ReplicaUnit
import com.habitline.sync.ReplicaCandidate
import com.habitline.sync.PROJECTION_PAGE
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest

internal data class BackupPreview(
    val source: String, val exportedAt: String, val counts: Map<String, Int>,
    val additions: Int, val matches: Int, val removals: Int, val conflictCount: Int, val conflicts: List<String>,
    val blocked: List<String>, val protectedRemovals: Int, val fingerprint: String, val mergeIssue: String?
) {
    val canMerge get() = conflictCount == 0 && blocked.isEmpty() && mergeIssue == null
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
    private val workspace = BackupWorkspace(db)
    private fun owner() = requireNotNull(tracker.migration()?.profileId) { "Open Habitline before managing backups." }
    private fun source(owner: String) = jsonObject("platform" to "android", "app" to "com.habitline",
        "schema" to "room-1", "installation" to owner, "profile" to owner, "xpStep" to DEFAULT_XP_LEVEL_STEP)

    private fun save(owner: String, key: String, value: String) {
        tracker.save(ProfilePreference(eventId("preference/$owner/$key"), owner, key, value))
    }

    private fun habitRecord(habit: LocalHabit, extra: JsonObject, schedules: List<ScheduleRevision>, reminderDays: Int?): BackupRecord {
        val flavors = extra.getAsJsonObject("frequencies")
        val revisions = schedules.mapIndexed { i, row ->
            val from = row.effectiveFrom.takeUnless { i == 0 && it == EARLIEST && extra.get("unbounded")?.asBoolean == true }
            val flavor = flavors?.optional(row.id)
            val frequency = when (row.frequency?.period) {
                com.habitline.data.FrequencyPeriod.WEEK -> "weekly_count"
                com.habitline.data.FrequencyPeriod.MONTH -> "monthly_count"
                null -> if (row.weekdayMask == 127 && flavor != "weekly") "daily" else "weekly"
            }
            jsonObject("id" to row.id, "from" to from, "start" to row.startDate, "days" to row.weekdayMask,
                "frequency" to frequency, "points" to row.points, "archived" to row.archived).apply {
                row.frequencyCount?.let { addProperty("target", it) }
            }
        }
        val icon = habit.icon.takeUnless { it == DEFAULT_ICON && extra.get("unknownIcon")?.asBoolean == true }
        val updated = habit.updatedAt.takeUnless { extra.optional("unknownUpdatedAt") == it }
        return BackupRecord("habit", jsonObject("id" to habit.id, "name" to habit.name, "description" to habit.description,
            "category" to habit.category, "icon" to icon, "priority" to habit.priority,
            "difficulty" to habit.difficulty, "habitType" to extra.optional("habitType"),
            "createdAt" to habit.createdAt, "updatedAt" to updated, "reward" to habit.xpValue,
            "reminderTime" to habit.reminderTime,
            "reminderDays" to if (habit.reminderTime != null) reminderDays else null,
            "revisions" to jsonArray(revisions)).apply {
            habit.evolution?.let { add("evolution", JsonParser.parseString(it)) }
        })
    }

    private fun completionRecord(mark: HabitCompletion) = BackupRecord("completion", jsonObject(
        "id" to mark.id, "habit" to mark.habitId, "day" to mark.day, "at" to mark.completedAt,
        "points" to mark.pointsEarned, "xp" to mark.xpEarned).apply {
        mark.targetVersion?.let { addProperty("targetVersion", it) }
    })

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
                add(habitRecord(habit, provenance("habit/${habit.id}"), schedules[habit.id].orEmpty(),
                    preferences["reminder-weekdays/${habit.id}"]?.toIntOrNull()))
            }
            for (mark in dao.completions(owner)) {
                add(completionRecord(mark))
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
            for (deletion in dao.deletions(owner).distinctBy { deletion ->
                portableDeletionEntity(deletion.entity) to deletion.entityId
            }) {
                add("delete", "entity" to portableDeletionEntity(deletion.entity), "id" to deletion.entityId, "at" to deletion.deletedAt)
            }
        }
        val withOrigin = rows.map { row ->
            row.copy(origin = metadata["backup/origin/" + row.key]?.let { JsonParser.parseString(it).asJsonObject })
        }
        return Snapshot(owner, withOrigin, dao.protectedHabits(owner,"",Int.MAX_VALUE))
    }

    private fun protected(owner: String): Sequence<String> = sequence {
        var after = ""
        while (true) {
            val page = dao.protectedHabits(owner,after,PROJECTION_PAGE)
            if (page.isEmpty()) break
            yieldAll(page)
            after = page.last()
        }
    }

    private fun currentFingerprint(archive: ByteArray, owner: String, live: String): String {
        val hash = MessageDigest.getInstance("SHA-256")
        hash.update(jsonObject("file" to digest(archive),"profile" to owner).toString().encodeToByteArray())
        for (row in workspace.rows(live)) hash.update(("\n" + row.json().toString()).encodeToByteArray())
        for (id in protected(owner)) hash.update(("\nprotected/" + id).encodeToByteArray())
        return hash.digest().joinToString("") { "%02x".format(it) }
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

    private fun inspect(archive: ByteArray, manifest: JsonObject, owner: String, live: String, incoming: String,
                        merged: String): BackupPreview {
        val conflicts = mutableListOf<String>()
        val blocked = mutableSetOf<String>()
        fun block(reason: String) {
            if (blocked.size < 16) blocked.add(reason)
            else if (reason !in blocked) blocked.add("Additional records are blocked.")
        }
        var matches = 0
        var additions = 0
        var conflictCount = 0
        val manifestSource = manifest.getAsJsonObject("source")
        val counts = BackupArchive.types.associateWith { manifest.getAsJsonObject("records").integer(it) }
        val localOrigin = originOf(source(owner))
        val archiveOrigin = originOf(manifestSource)
        for (row in workspace.rows(incoming)) {
            val (type, d) = row
            val existing = workspace.find(live,row)
            if (existing != null && existing.key == row.key && existing.data == d &&
                (existing.origin ?: localOrigin) == (row.origin ?: archiveOrigin)) { matches++; continue }
            if (type == "milestone" && existing != null) {
                block("An earned milestone differs from the saved claim.")
                continue
            }
            val belongsTo = when (type) {
                "xp" -> ownerFor(type, d.text("completion"))
                "delete" -> ownerFor(d.text("entity"), d.text("id"))
                else -> d.optional("id")?.let { ownerFor(type, it) }
            }
            if (belongsTo != null && belongsTo != owner) {
                block("$type key is already reserved.")
                continue
            }
            if (type == "habit") {
                for (entry in d.array("revisions")) {
                    val revision = entry.asJsonObject.text("id")
                    val other = dao.revisionHabit(revision)
                    if (other != null && (other != d.text("id") || dao.revisionOwner(revision) != owner)) {
                        block("A schedule revision key is already reserved.")
                    }
                }
                val revisions = d.array("revisions")
                if (revisions.size() > 1 && revisions[0].asJsonObject.optional("from") == null &&
                    revisions[1].asJsonObject.optional("from") == EARLIEST) {
                    block("This initial schedule boundary cannot be represented on this phone.")
                }
            }
            if (type == "completion" && d.get("points").isJsonNull) block("A completion has no saved points. Its history cannot be restored safely on this version.")
            if (type != "delete" && d.optional("id")?.let { workspace.get(live,"delete/$type/$it") != null } == true) {
                block("$type ${d.text("id")} has local deletion history.")
            } else if (type == "delete" && (existing != null || workspace.get(live,d.text("entity") + "/" + d.text("id")) != null)) {
                block("A deletion record conflicts with retained history.")
            } else if (existing != null) {
                conflictCount++
                if (conflicts.size < 8) conflicts += row.key
            } else {
                additions++
                workspace.add(incoming,row)
            }
        }
        if (manifestSource.integer("xpStep") != DEFAULT_XP_LEVEL_STEP &&
            (counts.getValue("xp") > 0 || counts.getValue("milestone") > 0)) block("This backup has a different XP rules step.")
        var mergeIssue: String? = null
        if (blocked.isEmpty() && conflictCount == 0) {
            try {
                for (row in workspace.rows(live)) workspace.stage(merged,row)
                for (type in BackupArchive.types) for (row in workspace.rows(incoming,type,true)) workspace.stage(merged,row)
                workspace.validate(merged,source(owner))
            }
            catch (error: IllegalArgumentException) { mergeIssue = error.message ?: "The merged history cannot be represented." }
        }
        return BackupPreview(manifestSource.text("platform"),manifest.text("exportedAt"),counts,additions,matches,
            workspace.removals(live,incoming),conflictCount,conflicts,blocked.toList(),
            protected(owner).count { workspace.get(incoming,"habit/$it") == null },currentFingerprint(archive,owner,live),mergeIssue)
    }

    suspend fun export(): ByteArray = withContext(Dispatchers.IO) {
        val live = db.withTransaction { snapshot() }
        BackupArchive.pack(source(live.owner), live.records)
    }

    fun replicaCandidates(): Sequence<ReplicaCandidate> = candidates(false)

    private fun candidates(archive: Boolean): Sequence<ReplicaCandidate> {
        check(db.inTransaction())
        val owner = owner()
        return sequence {
            for ((entity, source) in replicaSources) {
                if (archive && entity == "ledger") continue
                var after = ""
                while (true) {
                    val query = SimpleSQLiteQuery(source, arrayOf(owner, after, PROJECTION_PAGE))
                    val ids = db.openHelper.writableDatabase.query(query).use { cursor ->
                        buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
                    }
                    if (ids.isEmpty()) break
                    for (id in ids) replicaCandidate(owner,entity,id,archive)?.let { yield(it) }
                    after = ids.last()
                }
            }
        }
    }

    private fun replicaMetadata(owner: String, key: String) =
        tracker.preference(owner, "backup/$key")?.value?.let { JsonParser.parseString(it).asJsonObject }

    private fun replicaCandidate(owner: String, entity: String, nativeId: String, archive: Boolean = false): ReplicaCandidate? {
        var id = nativeId
        var type = entity
        var at: String? = null
        fun origin(record: BackupRecord) = record.copy(origin = replicaMetadata(owner, "origin/${record.key}"))
        val record = when (entity) {
            "habit" -> tracker.habit(id)?.takeIf { it.profileId == owner }?.let { habit ->
                val schedules = dao.replicaRevisions(id)
                if (schedules.size > 1024) null else
                    habitRecord(habit, replicaMetadata(owner, "provenance/habit/$id") ?: JsonObject(), schedules,
                        if (archive) tracker.preference(owner,"reminder-weekdays/$id")?.value?.toIntOrNull() else null).also {
                        if (!archive) for (field in listOf("reminderTime", "reminderDays", "updatedAt"))
                            it.data.add(field, com.google.gson.JsonNull.INSTANCE)
                    }
            }
            "completion" -> dao.replicaCompletion(id)?.let { mark ->
                completionRecord(mark)
            }
            "link" -> tracker.link(id)?.let { link ->
                val (first, second) = listOf(link.habitId, link.relatedHabitId).sorted()
                BackupRecord(entity, jsonObject("id" to id, "first" to first, "second" to second, "kind" to link.kind,
                    "createdAt" to replicaMetadata(owner, "provenance/link/$id")?.optional("createdAt")))
            }
            "goal" -> progress.goal(owner,id)?.let { goal ->
                BackupRecord(entity, jsonObject("id" to id, "title" to goal.title, "description" to goal.description,
                    "target" to goal.target, "start" to goal.startDate, "end" to goal.targetDate, "archivedOn" to goal.archivedOn,
                    "habits" to jsonArray(dao.replicaGoalLinks(id).map(::JsonPrimitive)),
                    "createdAt" to replicaMetadata(owner, "provenance/goal/$id")?.optional("createdAt")))
            }
            "challenge" -> progress.challenge(owner,id)?.let { challenge ->
                BackupRecord(entity, jsonObject("id" to id, "title" to challenge.title, "description" to challenge.description,
                    "target" to challenge.target, "start" to challenge.startDate, "end" to challenge.endDate,
                    "archivedOn" to challenge.archivedOn, "habits" to jsonArray(dao.replicaChallengeLinks(id).map(::JsonPrimitive)),
                    "mode" to challenge.kind))
            }
            "milestone" -> dao.replicaMilestone(owner,id)?.let { claim ->
                id = "${claim.kind}/${claim.subjectId}"
                BackupRecord(entity, jsonObject("kind" to claim.kind, "subject" to claim.subjectId, "title" to claim.title,
                    "description" to claim.description, "day" to claim.earnedOn))
            }
            "delete" -> {
                val deletion = dao.replicaDeletion(owner,id) ?: return null
                type = portableDeletionEntity(deletion.entity)
                id = deletion.entityId
                if (archive) {
                    if (deletion.entity == "link" && dao.hasDeletion(owner,"habit_relationship",id)) return null
                    val row = origin(BackupRecord("delete",jsonObject("entity" to type,"id" to id,"at" to deletion.deletedAt)))
                    return ReplicaCandidate("delete",id,ReplicaUnit("delete",id,row))
                }
                if ((deletion.entity != type && dao.hasDeletion(owner,type,id)) || ownerFor(type,id) == owner) return null
                at = deletion.deletedAt
                null
            }
            "ledger" -> {
                type = "completion"
                if (hasDeletion(owner,type,id)) return null
                at = dao.lifecycle(id).firstOrNull { it.kind == "reverse" }?.at
                null
            }
            else -> error("Unknown projection source")
        }
        val ledger = if (!archive && type == "completion") dao.lifecycle(id).filter { it.profileId == owner }.sortedBy { it.kind }.map { event ->
            origin(BackupRecord("xp", jsonObject("completion" to id, "habit" to event.habitId, "day" to event.day,
                "kind" to event.kind, "amount" to event.amount, "at" to event.at)))
        } else emptyList()
        val unit = if (record != null || at != null) ReplicaUnit(type,id,record?.let(::origin),ledger,at) else null
        return ReplicaCandidate(type,id,unit)
    }

    private fun stageLive(owner: String, slot: String) {
        for (candidate in candidates(true)) {
            val row = requireNotNull(candidate.unit?.record) { "Backup exceeds the archive record or size limit." }
            workspace.stage(slot,row)
        }
        var after = ""
        while (true) {
            val page = dao.archiveXpPage(owner,after,PROJECTION_PAGE)
            if (page.isEmpty()) break
            for (event in page) {
                val row = BackupRecord("xp",jsonObject("completion" to event.completionId,"habit" to event.habitId,
                    "day" to event.day,"kind" to event.kind,"amount" to event.amount,"at" to event.at))
                workspace.stage(slot,row.copy(origin = replicaMetadata(owner,"origin/${row.key}")))
            }
            after = page.last().id
        }
    }

    private fun <T> staged(owner: String, archive: ByteArray, run: (JsonObject,String,String,String) -> T): T {
        val input = BackupArchive.read(archive)
        return workspace.scoped(3) { (incoming,live,merged) ->
            for ((ordinal,row) in input.records.withIndex()) {
                workspace.stage(incoming,row,ordinal)
                if ((ordinal + 1) % PROJECTION_PAGE == 0) checkpoint("stage")
            }
            workspace.validate(incoming)
            stageLive(owner,live)
            run(input.manifest,live,incoming,merged)
        }
    }

    suspend fun preview(archive: ByteArray): BackupPreview = withContext(Dispatchers.IO) {
        db.withTransaction {
            val owner = owner()
            staged(owner,archive) { manifest,live,incoming,merged -> inspect(archive,manifest,owner,live,incoming,merged) }
        }
    }

    suspend fun apply(archive: ByteArray, confirmed: BackupPreview, replace: Boolean): Int = withContext(Dispatchers.IO) {
        val before = if (replace) db.withTransaction {
            val owner = owner()
            staged(owner,archive) { manifest,live,incoming,merged ->
                val preview = inspect(archive,manifest,owner,live,incoming,merged)
                check(preview == confirmed) { "Backup preview changed. Review the file again." }
                check(preview.canReplace) { "Resolve the reported backup conflicts first." }
            }
            snapshot()
        } else null
        val preimage = before?.let(::storeRecovery)
        try {
            SyncCapture(db, this@BackupStore).write(replace) {
                val owner = owner()
                staged(owner,archive) { manifest,live,incoming,merged ->
                    val plan = inspect(archive,manifest,owner,live,incoming,merged)
                    check(plan == confirmed) { "Backup preview changed. Review the file again." }
                    check(if (replace) plan.canReplace else plan.canMerge) { "Resolve the reported backup conflicts first." }
                    val archiveOrigin = originOf(manifest.getAsJsonObject("source"))
                    val applied = if (replace) {
                        val backup = BackupArchive.unpack(archive)
                        val old = requireNotNull(before)
                        val image = requireNotNull(preimage)
                        save(owner,"backup/recovery",image.first.name)
                        save(owner,"backup/recovery/${image.first.name}",image.second)
                        checkpoint("preimage")
                        clearForReplacement(old,backup)
                        val savedClaims = old.records.filter { it.type == "milestone" }.mapTo(mutableSetOf()) { it.key }
                        val rows = backup.records.filter { it.type != "milestone" || it.key !in savedClaims }
                        write(owner,{ type -> rows.asSequence().filter { it.type == type } },archiveOrigin,true)
                        rows.size
                    } else {
                        write(owner,{ type -> workspace.rows(incoming,type,true) },archiveOrigin,false)
                        plan.additions
                    }
                    workspace.scoped(1) { (projected) ->
                        stageLive(owner,projected)
                        workspace.validate(projected,source(owner))
                    }
                    checkpoint("commit")
                    applied
                }
            }
        } finally {
            if (preimage != null) withContext(NonCancellable + Dispatchers.IO) {
                val saved = db.withTransaction { tracker.preference(requireNotNull(before).owner, "backup/recovery/${preimage.first.name}") != null }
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

    private fun write(owner: String, records: (String) -> Sequence<BackupRecord>, archiveOrigin: JsonObject, replace: Boolean) {
        val localOrigin = originOf(source(owner))
        var written = 0
        for (type in BackupArchive.types) {
            for (row in records(type)) {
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
                            d.get("points").asDouble, d.optionalInt("xp"), d.optional("targetVersion")))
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
                        if (!hasDeletion(owner, entity, id)) tracker.insert(Deletion(uuid(), owner, entity, id, d.text("at")))
                    }
                }
                if (++written % PROJECTION_PAGE == 0) checkpoint("apply-page")
            }
            checkpoint(type)
        }
    }

    private fun writeHabit(owner: String, d: JsonObject, replace: Boolean) {
        val id = d.text("id")
        val updated = d.optional("updatedAt") ?: d.text("createdAt")
        val habit = LocalHabit(id, owner, d.text("name"), d.optional("icon") ?: DEFAULT_ICON, d.text("createdAt"), updated,
            d.text("description"), d.text("category"), d.text("priority"), d.optional("difficulty"), d.integer("reward"), d.optional("reminderTime"), d.get("evolution")?.toString())
        if (replace && tracker.habit(id)?.profileId == owner) tracker.update(habit) else tracker.insert(habit)
        val revisions = d.array("revisions").map { it.asJsonObject }
        for (r in revisions) {
            val period = when (r.text("frequency")) {
                "weekly_count" -> com.habitline.data.FrequencyPeriod.WEEK
                "monthly_count" -> com.habitline.data.FrequencyPeriod.MONTH
                else -> null
            }
            tracker.insert(ScheduleRevision(r.text("id"), id, r.optional("from") ?: EARLIEST, r.text("start"),
                r.integer("days"), r.get("points").asDouble, r.bool("archived"), period?.name, r.optionalInt("target")))
        }
        val flavor = jsonObject(*revisions.map { it.text("id") to it.text("frequency") }.toTypedArray())
        save(owner, "backup/provenance/habit/$id", jsonObject("habitType" to d.optional("habitType"),
            "unknownIcon" to (d.optional("icon") == null), "unknownUpdatedAt" to updated.takeIf { d.optional("updatedAt") == null },
            "unbounded" to (revisions.first().optional("from") == null), "frequencies" to flavor).toString())
        val weekdays = d.optionalInt("reminderDays")
        if (weekdays == null) tracker.deletePreference(owner, "reminder-weekdays/$id")
        else save(owner, "reminder-weekdays/$id", weekdays.toString())
    }

    // Peers can retain conflicting parent or occurrence records locally. Keep
    // blocked remote changes in the journal while applying the rest of the page.
    fun replicaBlocked(owner: String, operation: SyncMutation): Boolean {
        check(db.inTransaction())
        val (entity, id, kind) = Triple(operation.entity, operation.id, operation.kind)
        val current = ownerFor(entity, id)
        if (current != null && current != owner) return true
        if (current == owner && replicaCandidate(owner, entity, id)?.unit?.valid() != true) return true
        if (kind == "delete") return entity == "habit" && current == owner && dao.hasReplicaDependents(id)
        val data = operation.json.getAsJsonObject("record").getAsJsonObject("data")
        if (hasDeletion(owner, entity, id) ||
            replicaParents(entity, data).any { replicaCandidate(owner, "habit", it)?.unit?.valid() != true }) return true
        return when (entity) {
            "habit" -> {
                val old = decodeEvolution(tracker.habit(id)?.evolution)
                val incoming = decodeEvolution(data.get("evolution")?.toString())
                incoming.take(old.size) != old || incoming.getOrNull(old.size)?.let {
                    tracker.hasVersionedMarksSince(id, it.from)
                } == true
            }
            "completion" -> data.optional("targetVersion")?.let { version ->
                tracker.habit(data.text("habit"))?.versionOn(data.text("day"))?.id != version
            } == true || tracker.completion(data.text("habit"), data.text("day")) != null ||
                dao.lifecycle(id).any { it.kind == "reverse" }
            "link" -> tracker.linkBetween(data.text("first"), data.text("second"))?.let { it.id != id } == true
            "milestone" -> dao.replicaMilestoneId(owner,data.text("kind"),data.text("subject"))?.let { local ->
                replicaCandidate(owner,entity,local)?.unit?.record?.data != data
            } == true
            else -> false
        }
    }

    private fun replicaParents(entity: String, data: JsonObject) = when (entity) {
        "completion" -> listOf(data.text("habit"))
        "link" -> listOf(data.text("first"), data.text("second"))
        "goal", "challenge" -> data.array("habits").map { it.asString }
        else -> emptyList()
    }

    // Apply through the historical import writer so tracking and award rules never run on remote history.
    fun applyReplica(owner: String, operation: SyncMutation, origin: JsonObject) {
        check(db.inTransaction())
        require(this.owner() == owner)
        val (entity, id, kind) = Triple(operation.entity, operation.id, operation.kind)
        val current = ownerFor(entity, id)
        require(current == null || current == owner)
        val record = operation.json.get("record").takeUnless { it.isJsonNull }?.asJsonObject?.let(BackupArchive::readRecord)
        val ledger = operation.json.array("ledger").map { BackupArchive.readRecord(it.asJsonObject) }
        val rows = mutableListOf<BackupRecord>()
        if (entity == "completion") {
            require(kind in setOf("create", "delete"))
            val saved = dao.lifecycle(id)
            for (event in saved) {
                val candidate = ledger.single { it.data.text("kind") == event.kind }.data
                require(event.profileId == owner && candidate.text("completion") == id &&
                    candidate.text("habit") == event.habitId && candidate.text("day") == event.day &&
                    candidate.integer("amount") == event.amount && candidate.text("at") == event.at)
            }
            rows += ledger.filter { row -> saved.none { it.kind == row.data.text("kind") } }
        }
        if (kind == "delete") {
            if (current == owner) {
                when (entity) {
                    "habit" -> {
                        require(!dao.hasReplicaDependents(id))
                        tracker.deleteHabit(id)
                        for (key in listOf("reminder-weekdays", "reminder-delivered", "reminder-delivered-times",
                            "reminder-action", REMINDER_LAST_MESSAGE)) {
                            tracker.deletePreference(owner, "$key/$id")
                        }
                    }
                    "completion" -> tracker.deleteCompletion(id)
                    "link" -> tracker.deleteLink(id)
                    "goal" -> progress.deleteGoal(owner, id)
                    "challenge" -> progress.deleteChallenge(owner, id)
                }
            }
            rows += BackupRecord("delete", jsonObject("entity" to entity, "id" to id, "at" to operation.json.text("at")))
        } else {
            require(record != null && record.key == "$entity/$id")
            require(!hasDeletion(owner, entity, id))
            val d = record.data
            require(replicaParents(entity, d).all { tracker.habit(it)?.profileId == owner })
            when (entity) {
                "habit" -> {
                    val from = d.array("revisions").map { it.asJsonObject.optional("from") ?: EARLIEST }
                    require(from.zipWithNext().all { (older, newer) -> older < newer })
                    val local = tracker.habit(id)
                    val previous = decodeEvolution(local?.evolution)
                    require(decodeEvolution(d.get("evolution")?.toString()).take(previous.size) == previous)
                    val reminder = local?.reminderTime
                    val mask = reminder?.let { tracker.preference(owner, "reminder-weekdays/$id")?.value?.toIntOrNull() }
                    val preserved = d.deepCopy().apply {
                        addProperty("reminderTime", reminder)
                        addProperty("reminderDays", mask)
                    }
                    if (current == owner) dao.clearHabitRevisions(owner, id)
                    rows += record.copy(data = preserved)
                }
                "completion" -> {
                    require(!d.get("points").isJsonNull && current == null)
                    rows += record
                }
                else -> {
                    when (entity) {
                        "link" -> if (current == owner) tracker.deleteLink(id)
                        "goal" -> if (current == owner) progress.deleteGoal(owner, id)
                        "challenge" -> if (current == owner) {
                            require(progress.challenge(owner, id)?.kind == d.text("mode"))
                            progress.deleteChallenge(owner, id)
                        }
                    }
                    rows += record
                }
            }
        }
        write(owner,{ type -> rows.asSequence().filter { it.type == type } },origin,entity == "habit" && current == owner)
    }

    private fun hasDeletion(owner: String, entity: String, id: String) =
        dao.hasDeletion(owner, entity, id) || (entity == "link" && dao.hasDeletion(owner, "habit_relationship", id))

    private companion object {
        const val EARLIEST = "0001-01-01"
        const val DEFAULT_ICON = "⭐"

        fun portableDeletionEntity(entity: String) = if (entity == "habit_relationship") "link" else entity

        val replicaSources = listOf(
            "habit" to "SELECT id FROM habits WHERE profileId=? AND id>? ORDER BY id LIMIT ?",
            "completion" to """SELECT c.id FROM completions c JOIN habits h ON h.id=c.habitId
                WHERE h.profileId=? AND c.id>? ORDER BY c.id LIMIT ?""",
            "link" to """SELECT l.id FROM habit_relationships l JOIN habits h ON h.id=l.habitId
                WHERE h.profileId=? AND l.id>? ORDER BY l.id LIMIT ?""",
            "goal" to "SELECT id FROM goals WHERE profileId=? AND id>? ORDER BY id LIMIT ?",
            "challenge" to "SELECT id FROM challenges WHERE profileId=? AND id>? ORDER BY id LIMIT ?",
            "milestone" to "SELECT id FROM milestones WHERE profileId=? AND id>? ORDER BY id LIMIT ?",
            "delete" to "SELECT id FROM tombstones WHERE profileId=? AND id>? ORDER BY id LIMIT ?",
            "ledger" to """SELECT DISTINCT e.completionId FROM xp_events e WHERE e.profileId=? AND e.completionId>?
                AND NOT EXISTS(SELECT 1 FROM completions c WHERE c.id=e.completionId)
                ORDER BY e.completionId LIMIT ?"""
        )
    }
}
