package com.habitline.sync

import com.google.gson.JsonArray
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class SyncProtocolTest {
    private val scope = SyncScope(id(), id(), id(), id())
    private fun id() = UUID.randomUUID().toString()
    private fun cursor(position: Int) = "$position." + "a".repeat(43)
    private fun mutation() = SyncMutation.read(JsonObject().apply {
        addProperty("operationId", id())
        addProperty("entity", "habit")
        addProperty("id", id())
        addProperty("kind", "delete")
        addProperty("base", 0)
        add("baseOperationId", JsonNull.INSTANCE)
        addProperty("at", "2026-11-30T12:00:00Z")
        addProperty("schema", 1)
        add("record", JsonNull.INSTANCE)
        add("ledger", JsonArray())
    })

    @Test fun uploadReceiptsMustMatchOperationOrderAndScope() {
        val first = mutation()
        val second = mutation()
        val response = scope.envelope().apply {
            add("receipts", JsonArray().apply {
                for (op in listOf(first, second)) add(JsonObject().apply {
                    addProperty("operationId", op.operationId)
                    addProperty("outcome", "applied")
                    addProperty("sequence", 10)
                })
            })
        }
        assertEquals(first.operationId, SyncReceipt.read(scope, listOf(first, second), response).first().operationId)
        assertThrows(IllegalArgumentException::class.java) { SyncReceipt.read(scope, listOf(second, first), response) }
        response.addProperty("generation", id())
        assertThrows(IllegalArgumentException::class.java) { SyncReceipt.read(scope, listOf(first, second), response) }
    }

    @Test fun downloadCursorMustMatchLastOrderedRevision() {
        val response = scope.envelope().apply {
            add("operations", JsonArray().apply {
                add(JsonObject().apply {
                    addProperty("sequence", 3)
                    addProperty("revision", 1)
                    add("originDevice", JsonNull.INSTANCE)
                    add("operation", mutation().json)
                })
            })
            addProperty("more", false)
            addProperty("cursor", cursor(3))
        }
        assertEquals(3L, SyncPage.read(scope, cursor(1), response).operations.single().sequence)
        assertThrows(IllegalArgumentException::class.java) { SyncPage.read(scope, cursor(3), response) }
        response.addProperty("cursor", cursor(4))
        assertThrows(IllegalArgumentException::class.java) { SyncPage.read(scope, cursor(1), response) }
    }

    @Test fun operationBaseRequiresTheActualParentIdentity() {
        val invalid = mutation().json.apply { addProperty("base", 1) }
        assertThrows(IllegalArgumentException::class.java) { SyncMutation.read(invalid) }
        invalid.addProperty("baseOperationId", id())
        assertEquals(1L, SyncMutation.read(invalid).base)
    }
}
