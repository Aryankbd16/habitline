package com.habitline.pairing

import android.content.Context
import android.content.ContextWrapper
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.gson.Gson
import com.google.gson.JsonObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.Proxy
import java.net.URL
import java.security.KeyStore
import java.util.UUID
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManagerFactory

@RunWith(AndroidJUnit4::class)
class PairingTransportTest {
    @Test fun androidKeystoreCompletesPinnedPairingAndCertificateRenewal() {
        val arguments = InstrumentationRegistry.getArguments()
        val port = requireNotNull(arguments.getString("pairingFixturePort")).toInt()
        val anchor = requireNotNull(arguments.getString("pairingFixtureAnchor"))
        val trusted = requireNotNull(arguments.getString("pairingFixtureFingerprint"))
        val control = controlTransport(port, anchor, trusted)
        val payload = control("offer", null)
        val offer = PairOffer(payload.text("ip"), payload.number("pair").toInt(), payload.number("device").toInt(),
            payload.text("offer"), payload.text("secret"), payload.number("expires"), payload.text("ca"), payload.text("fingerprint"))
        assertEquals(trusted, offer.fingerprint)
        val app = ApplicationProvider.getApplicationContext<Context>()
        val folder = File(app.noBackupFilesDir, UUID.randomUUID().toString()).also { assertTrue(it.mkdir()) }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = folder }
        val identity = PairingIdentity(context)
        val transport = PairingTransport { url -> url.openConnection(Proxy.NO_PROXY) as HttpsURLConnection }
        val key = identity.deviceKey(create = true)
        assertNull(key.privateKey.encoded)
        val install = identity.installation()
        val profile = UUID.randomUUID().toString()
        val csr = key.csr()
        val digest = hash(bytes(csr, 2048))
        val access = mapOf("offer" to offer.id, "secret" to offer.secret)
        val nonce = transport.enrollment(offer, "challenge", access).text("nonce")
        val claim = transport.enrollment(offer, "claim", access + mapOf(
            "installation" to install, "profile" to profile, "name" to "Emulator Keystore",
            "csr" to csr, "proof" to key.proof(proofFields("claim", offer, nonce, install, profile, digest))
        ))
        assertEquals(key.identity, claim.text("identity"))
        val lookup = mapOf("claim" to claim.text("claim"))
        assertEquals("awaiting", transport.enrollment(offer, "collection", lookup).text("state"))
        control("approve", lookup + mapOf("code" to claim.text("code")))
        val collection = transport.enrollment(offer, "collection", lookup).text("nonce")
        val proof = key.proof(proofFields("collect", offer, collection, install, profile, digest, claim.text("claim")))
        val issued = transport.enrollment(offer, "certificate", lookup + mapOf("proof" to proof))
        val link = PairLink(1, profile, offer.ip, offer.devicePort, offer.ca, trusted, issued.text("id"),
            issued.text("certificate"), issued.text("issuer"), false)
        assertArrayEquals(key.publicKey.encoded, link.chain(key.publicKey).first().publicKey.encoded)
        val status = transport.status(link, key)
        assertEquals(link.id, status.text("id"))
        assertEquals(key.identity, status.text("identity"))

        // Persist through the production format while the bridge uses a loopback-only endpoint.
        identity.save(link.copy(ip = "192.168.1.12", confirmed = true))
        val reopened = PairingIdentity(context)
        assertEquals(install, reopened.installation())
        val reopenedKey = reopened.deviceKey(create = false)
        assertEquals(key.identity, reopenedKey.identity)
        assertEquals(link.id, reopened.link()?.id)
        assertEquals(link.id, transport.status(link, reopenedKey).text("id"))

        control("advance", emptyMap())
        val renewed = transport.renew(link, reopenedKey)
        assertEquals(link.id, renewed.text("id"))
        assertEquals(link.issuer, renewed.text("issuer"))
        val next = link.copy(client = renewed.text("certificate"))
        assertEquals(key.identity, transport.status(next, reopenedKey).text("identity"))
        val retired = assertThrows(PairFailure::class.java) { transport.status(link, reopenedKey) }
        assertEquals("unregistered", retired.code)
        control("revoke", mapOf("id" to link.id))
        val revoked = assertThrows(PairFailure::class.java) { transport.status(next, reopenedKey) }
        assertEquals("revoked", revoked.code)
        val wrongPin = offer.copy(fingerprint = "0".repeat(64))
        assertThrows(IllegalArgumentException::class.java) { transport.enrollment(wrongPin, "challenge", access) }
        // The fixture keeps the same trust anchor but presents a leaf for a different IP.
        control("wrong-san", emptyMap())
        assertThrows(SSLHandshakeException::class.java) {
            transport.status(next.copy(port = port), reopenedKey)
        }
    }

    private fun controlTransport(port: Int, anchor: String, fingerprint: String): (String, Map<String, String>?) -> JsonObject {
        val keys = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("fixture", serverAnchor(anchor, fingerprint))
        }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keys) }
        val tls = SSLContext.getInstance("TLSv1.2").apply { init(null, trust.trustManagers, null) }
        return { action, data ->
            val connection = URL("https", "127.0.0.1", port, "/$action").openConnection(Proxy.NO_PROXY) as HttpsURLConnection
            try {
                connection.connectTimeout = 5000
                connection.readTimeout = 5000
                connection.sslSocketFactory = tls.socketFactory
                if (data != null) {
                    connection.requestMethod = "POST"
                    connection.doOutput = true
                    connection.setRequestProperty("Content-Type", "application/json")
                    connection.outputStream.use { it.write(Gson().toJson(data).encodeToByteArray()) }
                }
                connection.inputStream.use { parseObject(it.bufferedReader().readText()) }
            } finally { connection.disconnect() }
        }
    }
}
