package com.habitline.sync

import androidx.room.withTransaction
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.habitline.backup.BackupStore
import com.habitline.backup.jsonObject
import com.habitline.data.DEFAULT_XP_LEVEL_STEP
import com.habitline.data.TrackerDatabase
import com.habitline.pairing.DeviceKey
import com.habitline.pairing.PairLink
import com.habitline.pairing.PairingTransport
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext

internal data class ReplicaReview(
    val id: String, val token: String, val slot: String, val fingerprint: String, val capturedAt: String,
    val upload: Long, val download: Long, val merge: Long, val skip: Long, val conflicts: Long,
    val unsupported: Long, val archived: Long, val tombstones: Long, val examples: List<String>, val recovery: Boolean
)
internal data class ReplicaConflict(val scope: SyncScope, val candidate: SyncMutation,
    val laptop: SyncMutation?, val reason: String, val resolvable: Boolean, val offset: Long)

internal class ReplicaController(
    private val db: TrackerDatabase, private val backup: BackupStore, private val transport: PairingTransport
) {
    private val journal = SyncJournal(db)
    private val client = SyncClient(transport,journal)
    private val projection = ReplicaProjection(db,backup)

    fun status(link: PairLink, key: DeviceKey): JsonObject =
        transport.sync(link,key,"status",jsonObject("version" to SYNC_VERSION))

    fun scope(link: PairLink, status: JsonObject): SyncScope =
        SyncScope(link.profile,link.id,status.string("generation"),status.string("session"))

    suspend fun checkpoint(scope: SyncScope) = journal.checkpoint(scope)
    suspend fun pendingCount(scope: SyncScope) = journal.pendingCount(scope)

    suspend fun preview(link: PairLink, key: DeviceKey, recovery: Boolean): ReplicaReview {
        val slot = "review/${link.profile}/${UUID.randomUUID()}"
        val snapshot = db.withTransaction {
            projection.discardDrafts(link.profile)
            projection.populate(slot)
            Triple(projection.fingerprint(slot),projection.invalidCount(slot),projection.invalidExamples(slot))
        }
        try {
            val staged = transport.sync(link,key,"review-start",jsonObject("version" to SYNC_VERSION,"recovery" to recovery,
                "snapshot" to snapshot.first,"xpStep" to DEFAULT_XP_LEVEL_STEP))
            val review = staged.string("review")
            val capturedAt = staged.string("capturedAt")
            var skipped = staged.sequence("staged")
            var position = ReplicaProjection.Position()
            while (true) {
                val source = db.withTransaction { projection.page(slot,position) }
                if (source.isEmpty()) break
                val page = JsonArray()
                var bytes = 1024
                for (item in source) {
                    if (skipped > 0) {
                        skipped--
                        position = item.position
                        continue
                    }
                    val mutation = initial(item.unit,review,capturedAt).json
                    val size = mutation.toString().encodeToByteArray().size + 1
                    if (bytes + size > SYNC_FRAME_BYTES) break
                    bytes += size
                    page.add(mutation)
                    position = item.position
                }
                if (page.size() > 0) transport.sync(link,key,"review-add",
                    jsonObject("version" to SYNC_VERSION,"review" to review,"operations" to page))
            }
            check(skipped == 0L) { "The staged phone snapshot changed." }
            val response = transport.sync(link,key,"review-preview",jsonObject("version" to SYNC_VERSION,"review" to review))
            return ReplicaReview(review,response.string("confirmation"),slot,snapshot.first,capturedAt,
                response.sequence("upload"),response.sequence("download"),response.sequence("merge"),response.sequence("skip"),
                response.sequence("resolve"),response.sequence("unsupported") + snapshot.second,
                response.sequence("archived"),response.sequence("tombstones"),
                (response.getAsJsonArray("conflicts") + response.getAsJsonArray("unsupportedExamples")).map { it.asString } +
                    snapshot.third,recovery)
        } catch (error: Exception) {
            withContext(NonCancellable) { db.withTransaction { projection.discard(slot) } }
            throw error
        }
    }

    suspend fun confirm(link: PairLink, key: DeviceKey, review: ReplicaReview): SyncScope {
        db.withTransaction { verifySnapshot(review) }
        val response = transport.sync(link,key,"review-confirm",jsonObject("version" to SYNC_VERSION,
            "review" to review.id,"confirmation" to review.token))
        val scope = scope(link,response)
        if (journal.checkpoint(scope) == null) db.withTransaction {
            verifySnapshot(review)
            journal.start(scope,response.string("cursor"))
            var position = ReplicaProjection.Position()
            while (true) {
                val page = projection.page(review.slot,position)
                if (page.isEmpty()) break
                for (item in page) journal.insert(scope,initial(item.unit,review.id,review.capturedAt))
                position = page.last().position
            }
            projection.discard(review.slot)
        }
        return scope
    }

    private fun verifySnapshot(review: ReplicaReview) {
        val current = UUID.randomUUID().toString()
        try {
            projection.populate(current)
            check(projection.fingerprint(current) == review.fingerprint &&
                projection.fingerprint(review.slot) == review.fingerprint) { "The phone changed. Review synchronization again." }
        } finally { projection.discard(current) }
    }

    private fun initial(unit: ReplicaUnit, review: String, capturedAt: String) =
        unit.initial(UUID.nameUUIDFromBytes("$review/${unit.key}".encodeToByteArray()).toString(),capturedAt)

    suspend fun synchronize(scope: SyncScope, link: PairLink, key: DeviceKey): SyncResult {
        return client.synchronize(scope,link,key, { backup.replicaBlocked(scope.profile,it) }) { apply(scope,it) }
    }

    fun conflict(link: PairLink, key: DeviceKey, offset: Long): ReplicaConflict? {
        val scope = scope(link,status(link,key))
        val response = transport.sync(link,key,"conflicts",scope.envelope().apply { addProperty("offset",offset) })
        val data = response.get("conflict").takeUnless { it.isJsonNull }?.asJsonObject ?: return null
        val candidate = SyncMutation.read(data.getAsJsonObject("candidate"))
        val authority = data.get("authority").takeUnless { it.isJsonNull }?.asJsonObject?.getAsJsonObject("operation")
            ?.let(SyncMutation::read)
        return ReplicaConflict(scope,candidate,authority,data.string("reason"),data.get("resolvable").asBoolean,offset)
    }

    suspend fun resolve(link: PairLink, key: DeviceKey, conflict: ReplicaConflict) {
        val laptop = requireNotNull(conflict.laptop)
        val scope = conflict.scope
        require(conflict.resolvable && link.id == scope.device && link.profile == scope.profile)
        journal.useLaptopVersion(scope,conflict.candidate,laptop) { apply(scope,it) }
        val response = transport.sync(link,key,"conflict-ack",scope.envelope().apply {
            addProperty("operationId",conflict.candidate.operationId)
            addProperty("authority",laptop.operationId)
        })
        require(response.get("resolved").asBoolean)
    }

    private fun apply(scope: SyncScope, mutation: SyncMutation) {
        val origin = jsonObject("platform" to "laptop","installation" to scope.generation,"profile" to scope.profile)
        backup.applyReplica(scope.profile,mutation,origin)
    }
}
