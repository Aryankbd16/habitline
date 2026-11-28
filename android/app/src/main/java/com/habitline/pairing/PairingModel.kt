package com.habitline.pairing

import android.app.Application
import android.os.Build
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.room.withTransaction
import com.google.gson.JsonObject
import com.habitline.data.TrackerDatabase
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.security.cert.CertificateExpiredException

internal enum class PairPhase { UNPAIRED, VERIFY_LAPTOP, CONNECTING, AWAITING_APPROVAL, PAIRED, UNAVAILABLE, EXPIRED, REVOKED, FAILED, REPAIR }

internal data class PairUi(
    val phase: PairPhase = PairPhase.UNPAIRED, val ip: String? = null, val fingerprint: String? = null,
    val identity: String? = null, val comparison: String? = null, val saved: Boolean = false
)

internal class PairingModel(context: Application) : AndroidViewModel(context) {
    private val local by lazy { PairingIdentity(context) }
    private val transport = PairingTransport.wifi(context)
    private val mutable = MutableStateFlow(PairUi())
    val state = mutable.asStateFlow()
    private var operation: Job? = null
    private var offer: PairOffer? = null

    fun prepare(value: String, enteredIp: String? = null) {
        if (operation?.isActive == true || mutable.value.saved) return
        offer = null
        runCatching { PairOffer.parse(value.trim()).also { require(enteredIp == null || it.ip == enteredIp.trim()) } }
            .onSuccess {
                offer = it
                mutable.value = PairUi(PairPhase.VERIFY_LAPTOP, it.ip, it.fingerprint)
            }
            .onFailure { mutable.value = PairUi(PairPhase.FAILED) }
    }

    fun begin() {
        val selected = offer ?: return
        offer = null
        runOperation {
            val profile = profile()
            require(local.link() == null)
            val device = local.deviceKey(create = true)
            val installation = local.installation()
            val csr = device.csr()
            val digest = hash(bytes(csr, 2048))
            val challenge = transport.enrollment(selected, "challenge", mapOf("offer" to selected.id, "secret" to selected.secret))
                .text("nonce").also { require(bytes(it, 32).size == 32) }
            ensureActive()
            val name = Build.MODEL.trim().take(64).filterNot(Char::isISOControl).ifBlank { "Android" }
            val claim = transport.enrollment(selected, "claim", mapOf(
                "offer" to selected.id, "secret" to selected.secret, "installation" to installation,
                "profile" to profile, "name" to name, "csr" to csr,
                "proof" to device.proof(proofFields("claim", selected, challenge, installation, profile, digest))
            ))
            require(claim.text("identity") == device.identity)
            val claimId = claim.text("claim").also { require(idPattern.matches(it)) }
            val comparison = claim.text("code").also { require(Regex("[0-9]{6}").matches(it)) }
            mutable.value = PairUi(PairPhase.AWAITING_APPROVAL, selected.ip, selected.fingerprint, device.identity, comparison)
            while (System.currentTimeMillis() < selected.expires) {
                delay(2250)
                val state = try {
                    transport.enrollment(selected, "collection", mapOf("claim" to claimId))
                } catch (error: java.io.IOException) {
                    // A brief Wi-Fi interruption can be retried until the original offer expires.
                    continue
                }
                if (state.text("state") == "awaiting") continue
                require(state.text("state") == "approved")
                val nonce = state.text("nonce").also { require(bytes(it, 32).size == 32) }
                val proof = device.proof(proofFields("collect", selected, nonce, installation, profile, digest, claimId))
                val issued = try {
                    transport.enrollment(selected, "certificate", mapOf("claim" to claimId, "proof" to proof))
                } catch (_: java.io.IOException) {
                    continue
                }
                val link = PairLink(1, profile, selected.ip, selected.devicePort, selected.ca, selected.fingerprint,
                    issued.text("id").also { require(idPattern.matches(it)) }, issued.text("certificate"), issued.text("issuer"), false)
                ensureActive()
                link.chain(device.publicKey)
                local.save(link)
                mutable.value = PairUi(PairPhase.CONNECTING, link.ip, link.serverFingerprint, device.identity, saved = true)
                connect(link, device)
                return@runOperation
            }
            throw PairFailure("offer_unavailable")
        }
    }

    fun refresh(newAddress: String? = null) = runOperation {
        val saved = try { local.link() } catch (_: Exception) { throw PairFailure("key_unavailable") }
        if (saved == null) {
            mutable.value = PairUi()
            return@runOperation
        }
        if (saved.profile != profile()) throw PairFailure("profile_changed")
        val device = try { local.deviceKey(create = false) } catch (_: Exception) { throw PairFailure("key_unavailable") }
        val candidate = if (newAddress == null) saved else saved.copy(ip = newAddress.trim().also { require(privateIp(it)) })
        mutable.value = PairUi(PairPhase.CONNECTING, saved.ip, saved.serverFingerprint, device.identity, saved = true)
        connect(candidate, device)
    }

    fun cancel() {
        offer = null
        operation?.cancel()
        val saved = mutable.value.saved
        mutable.value = if (saved) mutable.value.copy(phase = PairPhase.UNAVAILABLE, comparison = null) else PairUi()
    }

    fun forget() = runOperation {
        local.forget()
        mutable.value = PairUi()
    }

    private fun runOperation(task: suspend kotlinx.coroutines.CoroutineScope.() -> Unit) {
        if (operation?.isActive == true) return
        mutable.value = mutable.value.copy(phase = PairPhase.CONNECTING, comparison = null)
        operation = viewModelScope.launch {
            try { withContext(Dispatchers.IO, task) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (error: Exception) {
                val phase = when {
                    error is CertificateExpiredException || error is PairFailure && error.code == "expired" -> PairPhase.EXPIRED
                    error is PairFailure && error.code == "revoked" -> PairPhase.REVOKED
                    error is PairFailure && error.code in setOf("key_unavailable", "profile_changed", "unregistered", "already_registered") -> PairPhase.REPAIR
                    error is java.io.IOException || error is PairFailure && error.code in setOf("wifi_unavailable", "interface_lost") -> PairPhase.UNAVAILABLE
                    else -> PairPhase.FAILED
                }
                mutable.value = mutable.value.copy(phase = phase, comparison = null)
            }
        }
    }

    private suspend fun profile(): String {
        val db = TrackerDatabase.open(getApplication())
        return db.withTransaction { requireNotNull(db.tracker().migration()?.profileId).also { require(idPattern.matches(it)) } }
    }

    private suspend fun kotlinx.coroutines.CoroutineScope.connect(link: PairLink, device: DeviceKey) {
        val status = transport.status(link, device)
        verifyStatus(status, link, device)
        ensureActive()
        var confirmed = link.copy(confirmed = true)
        local.save(confirmed)
        if (status.number("expires") - System.currentTimeMillis() <= 2 * 86_400_000L) {
            val issued = try { transport.renew(confirmed, device) } catch (error: PairFailure) {
                if (error.code == "renewal_not_due") null else throw error
            }
            if (issued != null) {
                require(issued.text("id") == link.id && issued.text("issuer") == link.issuer)
                val pending = confirmed.copy(client = issued.text("certificate"), confirmed = false)
                require(pending.chain(device.publicKey).first().notAfter.after(confirmed.chain(device.publicKey).first().notAfter))
                ensureActive()
                local.save(pending)
                verifyStatus(transport.status(pending, device), pending, device)
                ensureActive()
                confirmed = pending.copy(confirmed = true)
                local.save(confirmed)
            }
        }
        mutable.value = PairUi(PairPhase.PAIRED, confirmed.ip, confirmed.serverFingerprint, device.identity, saved = true)
    }

    private fun verifyStatus(status: JsonObject, link: PairLink, device: DeviceKey) {
        require(status.keySet() == setOf("id", "identity", "expires"))
        require(status.text("id") == link.id && status.text("identity") == device.identity)
        require(status.number("expires") > System.currentTimeMillis())
    }
}
