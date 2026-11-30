package com.habitline.sync

import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey
import com.habitline.data.LocalProfile

@Entity(
    tableName = "sync_replica",
    primaryKeys = ["profile", "device", "generation", "session"],
    foreignKeys = [ForeignKey(entity = LocalProfile::class, parentColumns = ["id"], childColumns = ["profile"])]
)
internal data class ReplicaState(
    val profile: String, val device: String, val generation: String, val session: String,
    val cursor: String, val lastSuccessAt: String?
)

@Entity(
    tableName = "sync_replica_outbox",
    foreignKeys = [ForeignKey(entity = ReplicaState::class, parentColumns = ["profile", "device", "generation", "session"],
        childColumns = ["profile", "device", "generation", "session"])],
    indices = [
        Index(value = ["operationId"], unique = true),
        Index(value = ["profile", "device", "generation", "session", "outcome", "ordinal"], name = "sync_replica_pending"),
        Index(value = ["profile", "device", "generation", "session", "entity", "entityId", "ordinal"], name = "sync_replica_entity")
    ]
)
internal data class ReplicaOutbox(
    @PrimaryKey(autoGenerate = true) val ordinal: Long,
    val profile: String, val device: String, val generation: String, val session: String,
    val entity: String, val entityId: String, val operationId: String, val payload: String,
    val outcome: String?, val peerSequence: Long?
)

@Entity(
    tableName = "sync_replica_heads",
    primaryKeys = ["profile", "device", "generation", "session", "entity", "entityId"],
    foreignKeys = [ForeignKey(entity = ReplicaState::class, parentColumns = ["profile", "device", "generation", "session"],
        childColumns = ["profile", "device", "generation", "session"])]
)
internal data class ReplicaHead(
    val profile: String, val device: String, val generation: String, val session: String,
    val entity: String, val entityId: String, val revision: Long, val operationId: String
)

@Entity(
    tableName = "sync_replica_held",
    primaryKeys = ["profile", "device", "generation", "session", "sequence"],
    foreignKeys = [ForeignKey(entity = ReplicaState::class, parentColumns = ["profile", "device", "generation", "session"],
        childColumns = ["profile", "device", "generation", "session"])]
)
internal data class HeldReplicaMutation(
    val profile: String, val device: String, val generation: String, val session: String,
    val entity: String, val entityId: String, val sequence: Long, val payload: String
)

@Entity(
    tableName = "sync_projection_work",
    primaryKeys = ["slot", "key"],
    indices = [Index(value = ["slot", "rank", "key"])]
)
internal data class ReplicaProjectionRow(
    val slot: String, val key: String, val rank: Int, val payload: String?, val deleted: Boolean
)
