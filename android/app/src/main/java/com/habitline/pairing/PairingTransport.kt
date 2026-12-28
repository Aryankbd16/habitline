package com.habitline.pairing

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.habitline.sync.SYNC_FRAME_BYTES
import java.io.ByteArrayOutputStream
import java.net.Inet4Address
import java.net.Proxy
import java.net.URL
import java.security.KeyStore
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

internal class PairFailure(val code: String) : Exception(code)

internal class PairKeyManager(
    private val key: DeviceKey,
    private val chain: Array<X509Certificate>,
    private val reportTls: ((String) -> Unit)? = null
) : X509ExtendedKeyManager() {
    private fun permitted(types: Array<out String>?, issuers: Array<out Principal>?): Boolean {
        val issuerMatches = issuers.isNullOrEmpty() || issuers.any { it == chain.last().subjectX500Principal }
        val accepted = types?.any { it == "EC" || it.startsWith("EC_") } == true && issuerMatches
        reportTls?.invoke("keyTypes=${types.orEmpty().joinToString()} issuerCount=${issuers?.size ?: 0} " +
            "issuerMatches=$issuerMatches alias=${if (accepted) "habitline" else "none"}")
        return accepted
    }
    override fun getClientAliases(type: String?, issuers: Array<out Principal>?) =
        if (type != null && permitted(arrayOf(type), issuers)) arrayOf("habitline") else null
    override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: java.net.Socket?) =
        if (permitted(types, issuers)) "habitline" else null
    override fun chooseEngineClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, engine: javax.net.ssl.SSLEngine?) =
        if (permitted(types, issuers)) "habitline" else null
    override fun getCertificateChain(alias: String?) = if (alias == "habitline") chain.clone() else null
    override fun getPrivateKey(alias: String?): PrivateKey? {
        val selected = key.privateKey.takeIf { alias == "habitline" }
        reportTls?.invoke("privateKeyReturned=${selected != null}")
        return selected
    }
    override fun getServerAliases(type: String?, issuers: Array<out Principal>?) = null
    override fun chooseServerAlias(type: String?, issuers: Array<out Principal>?, socket: java.net.Socket?) = null
}

internal fun pinnedServerTrust(ca: String, fingerprint: String, ip: String): X509TrustManager {
    val anchor = serverAnchor(ca, fingerprint)
    val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
        load(null)
        setCertificateEntry("laptop", anchor)
    }
    val platform = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
        init(store)
    }.trustManagers.filterIsInstance<X509TrustManager>().single()
    return object : X509TrustManager {
        override fun getAcceptedIssuers(): Array<X509Certificate> = platform.acceptedIssuers
        override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
            platform.checkClientTrusted(chain, authType)

        override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
            platform.checkServerTrusted(chain, authType)
            // Verify the numeric endpoint while the handshake validates the server.
            // The platform HTTPS hostname verifier remains active as well.
            if (chain.firstOrNull()?.subjectAlternativeNames?.any { entry ->
                    entry.getOrNull(0) == 7 && entry.getOrNull(1) == ip
                } != true) throw CertificateException("The laptop certificate has no matching IP SAN")
        }
    }
}

internal class PairingTransport(
    private val reportTls: ((String) -> Unit)? = null,
    private val connect: (URL) -> HttpsURLConnection
) {
    private val gson = Gson()

    fun enrollment(offer: PairOffer, action: String, data: Map<String, Any>): JsonObject {
        require(action in setOf("challenge", "claim", "collection", "certificate"))
        return request(offer.ip, offer.pairPort, "/v1/pair/$action", offer.ca, offer.fingerprint,
            gson.toJson(data).encodeToByteArray(), null)
    }

    fun status(link: PairLink, device: DeviceKey): JsonObject =
        request(link.ip, link.port, "/v1/device/status", link.serverCa, link.serverFingerprint, null, PairKeyManager(device, link.chain(device.publicKey), reportTls))

    fun renew(link: PairLink, device: DeviceKey): JsonObject =
        request(link.ip, link.port, "/v1/device/renew", link.serverCa, link.serverFingerprint, "{}".encodeToByteArray(),
            PairKeyManager(device, link.chain(device.publicKey), reportTls))

    fun sync(link: PairLink, device: DeviceKey, action: String, data: JsonObject): JsonObject {
        require(action in setOf("status", "push", "pull", "ack", "requested",
            "review-start", "review-add", "review-preview", "review-confirm", "conflicts", "conflict-ack"))
        return request(link.ip, link.port, "/sync/v1/$action", link.serverCa, link.serverFingerprint, data.toString().encodeToByteArray(),
            PairKeyManager(device, link.chain(device.publicKey), reportTls), SYNC_FRAME_BYTES)
    }

    private fun request(
        ip: String, port: Int, path: String, ca: String, fingerprint: String, body: ByteArray?,
        keyManager: PairKeyManager?, limit: Int = 6144
    ): JsonObject {
        val trust = pinnedServerTrust(ca, fingerprint, ip)
        val tls = SSLContext.getInstance("TLSv1.2").apply {
            init(keyManager?.let { arrayOf(it) }, arrayOf(trust), null)
        }
        val connection = connect(URL("https", ip, port, path))
        try {
            connection.sslSocketFactory = tls.socketFactory
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 4500
            connection.readTimeout = 5500
            connection.setRequestProperty("Accept", "application/json")
            if (body != null) {
                require(body.size in 1..limit)
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val code = connection.responseCode
            reportTls?.invoke("cipher=${connection.cipherSuite} status=$code")
            if (code !in 200..299) {
                val error = connection.errorStream?.use { stream ->
                    runCatching { parseObject(readBounded(stream)).text("code") }.getOrNull()
                }
                throw PairFailure(error?.takeIf { it.matches(Regex("[a-z_]{1,40}")) } ?: "unavailable")
            }
            require(connection.contentType?.substringBefore(';') == "application/json")
            return connection.inputStream.use { parseObject(readBounded(it, limit)) }
        } finally {
            connection.disconnect()
        }
    }

    private fun readBounded(stream: java.io.InputStream, limit: Int = 6144): String {
        val output = ByteArrayOutputStream()
        val chunk = ByteArray(2048)
        while (true) {
            val count = stream.read(chunk)
            if (count < 0) return output.toByteArray().decodeToString(throwOnInvalidSequence = true)
            require(output.size() + count <= limit)
            output.write(chunk, 0, count)
        }
    }

    companion object {
        @Suppress("DEPRECATION") // Enumerate Wi-Fi routes without location-sensitive SSID information.
        fun wifi(context: Context) = PairingTransport { url ->
            require(privateIp(url.host))
            val manager = context.getSystemService(ConnectivityManager::class.java)
            val target = url.host.split('.').map(String::toInt).fold(0) { value, part -> (value shl 8) or part }
            val links = manager.allNetworks.filter { network ->
                manager.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true &&
                    manager.getLinkProperties(network)?.linkAddresses.orEmpty().any { address ->
                        val local = address.address as? Inet4Address ?: return@any false
                        if (address.prefixLength !in 8..30) return@any false
                        val mask = -1 shl (32 - address.prefixLength)
                        val numeric = local.address.fold(0) { value, part -> (value shl 8) or (part.toInt() and 255) }
                        (numeric and mask) == (target and mask)
                    }
            }
            val wifi = links.singleOrNull() ?: throw PairFailure("wifi_unavailable")
            wifi.openConnection(url, Proxy.NO_PROXY) as HttpsURLConnection
        }
    }
}
