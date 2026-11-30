package com.habitline.sync

import com.google.gson.JsonArray
import com.habitline.backup.jsonObject
import com.habitline.pairing.DeviceKey
import com.habitline.pairing.PairLink
import com.habitline.pairing.PairingTransport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.time.Instant

internal data class SyncResult(val uploaded: Int, val downloaded: Int, val conflicts: Long, val complete: Boolean,
    val held: Long, val pending: Boolean)

internal class SyncClient(private val transport: PairingTransport, private val journal: SyncJournal) {
    private val lock = Mutex()

    suspend fun synchronize(
        scope: SyncScope, link: PairLink, key: DeviceKey,
        blocked: (SyncMutation) -> Boolean, apply: (SyncMutation) -> Unit
    ): SyncResult = lock.withLock {
        withContext(Dispatchers.IO) {
            require(link.confirmed && scope.profile == link.profile && scope.device == link.id)
            var cursor = requireNotNull(journal.checkpoint(scope)).cursor
            var uploads = 0
            var downloads = 0
            var conflicts = 0L
            for (batch in 0 until MAX_BATCHES) {
                val pending = journal.pending(scope)
                if (pending.isEmpty()) break
                val request = scope.envelope().apply {
                    add("operations", JsonArray().also { items -> pending.forEach { items.add(it.json) } })
                }
                val response = transport.sync(link, key, "push", request)
                val receipts = SyncReceipt.read(scope, pending, response)
                journal.acknowledgeUpload(scope, receipts)
                uploads += receipts.size
            }
            for (batch in 0 until MAX_BATCHES) {
                val pull = scope.envelope().apply { addProperty("cursor", cursor) }
                val page = SyncPage.read(scope, cursor, transport.sync(link, key, "pull", pull))
                journal.applyPage(scope, page, blocked, apply)
                downloads += page.operations.size
                cursor = page.cursor
                val isFinalPage = !page.more && journal.pending(scope).isEmpty()
                val ack = jsonObject("version" to SYNC_VERSION, "generation" to scope.generation,
                    "session" to scope.session, "cursor" to cursor, "final" to isFinalPage)
                val response = transport.sync(link, key, "ack", ack)
                response.fields("version", "generation", "session", "cursor", "lastSuccessAt", "conflicts", "caughtUp")
                scope.validate(response)
                require(response.string("cursor") == cursor)
                val successAt = response.nullableString("lastSuccessAt")?.also { Instant.parse(it) }
                val caughtUp = response.get("caughtUp").asJsonPrimitive
                require(caughtUp.isBoolean)
                conflicts = response.sequence("conflicts")
                journal.acknowledgeDownload(scope, cursor, successAt)
                if (isFinalPage && caughtUp.asBoolean) {
                    checkNotNull(successAt)
                    return@withContext SyncResult(uploads, downloads, conflicts, true, journal.heldCount(scope), false)
                }
                if (!page.more && !isFinalPage) break
            }
            SyncResult(uploads, downloads, conflicts, false, journal.heldCount(scope), journal.pending(scope).isNotEmpty())
        }
    }

    private companion object {
        const val MAX_BATCHES = 8
    }
}
