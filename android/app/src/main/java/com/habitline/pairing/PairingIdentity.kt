package com.habitline.pairing

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.util.Base64
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.bouncycastle.asn1.ASN1Integer
import org.bouncycastle.asn1.ASN1Sequence
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.bouncycastle.pkcs.jcajce.JcaPKCS10CertificationRequestBuilder
import java.io.File
import java.security.KeyFactory
import java.security.KeyStore
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.util.UUID

internal const val OFFER_PREFIX = "habitline-pair:v1:"
internal const val CLIENT_EKU = "1.3.6.1.5.5.7.3.2"
internal val idPattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
private val digestPattern = Regex("[0-9a-f]{64}")
private val base64Pattern = Regex("[A-Za-z0-9_-]+")
private val gson = Gson()

internal fun bytes(value: String, limit: Int): ByteArray {
    require(value.length <= (limit * 4 + 2) / 3 && base64Pattern.matches(value))
    return Base64.getUrlDecoder().decode(value).also {
        require(it.isNotEmpty() && it.size <= limit && encode(it) == value)
    }
}

internal fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
internal fun hash(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

internal fun certificate(encoded: String): X509Certificate {
    val data = bytes(encoded, 2048)
    return CertificateFactory.getInstance("X.509").generateCertificate(data.inputStream()) as X509Certificate
}

internal fun privateIp(value: String): Boolean {
    val parts = value.split('.')
    if (parts.size != 4) return false
    val octets = parts.map { part ->
        part.toIntOrNull()?.takeIf { it in 0..255 && it.toString() == part } ?: return false
    }
    val (a, b) = octets
    return a == 10 || a == 172 && b in 16..31 || a == 192 && b == 168
}

internal fun JsonObject.text(key: String): String =
    get(key)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString ?: error("Invalid pairing data")

internal fun JsonObject.number(key: String): Long {
    val value = get(key)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asString ?: error("Invalid pairing data")
    require(Regex("[0-9]{1,16}").matches(value))
    return value.toLong()
}

internal fun parseObject(input: String): JsonObject = JsonParser.parseString(input).asJsonObject
internal fun proofFields(
    purpose: String, offer: PairOffer, nonce: String, installation: String, profile: String, csr: String,
    claim: String? = null
) = listOfNotNull("habitline-pairing-v1", purpose, offer.fingerprint, offer.id, nonce, installation, profile, csr, claim)

internal data class PairOffer(
    val ip: String, val pairPort: Int, val devicePort: Int, val id: String, val secret: String,
    val expires: Long, val ca: String, val fingerprint: String
) {
    override fun toString(): String = "PairOffer(ip=$ip, expires=$expires)"

    companion object {
        fun parse(code: String): PairOffer {
            require(code.startsWith(OFFER_PREFIX) && code.length <= 4000)
            val payload = parseObject(bytes(code.removePrefix(OFFER_PREFIX), 2816).decodeToString(throwOnInvalidSequence = true))
            require(payload.keySet() == setOf("v", "ip", "pair", "device", "offer", "secret", "expires", "ca", "fingerprint"))
            require(payload.number("v") == 1L)
            val ip = payload.text("ip").also { require(privateIp(it)) }
            val pair = payload.number("pair").also { require(it in 1024..65535) }.toInt()
            val device = payload.number("device").also { require(it in 1024..65535 && it.toInt() != pair) }.toInt()
            val id = payload.text("offer").also { require(idPattern.matches(it)) }
            val secret = payload.text("secret").also { require(bytes(it, 32).size == 32) }
            val expires = payload.number("expires")
            require(expires in (System.currentTimeMillis() - 30_000)..(System.currentTimeMillis() + 330_000))
            val ca = payload.text("ca")
            val fingerprint = payload.text("fingerprint")
            serverAnchor(ca, fingerprint)
            return PairOffer(ip, pair, device, id, secret, expires, ca, fingerprint)
        }
    }
}

internal fun serverAnchor(encoded: String, expected: String): X509Certificate {
    val root = certificate(encoded)
    require(digestPattern.matches(expected) && hash(root.encoded) == expected)
    require(root.basicConstraints >= 0 && root.keyUsage?.getOrNull(5) == true)
    require(root.subjectX500Principal == root.issuerX500Principal)
    root.checkValidity()
    root.verify(root.publicKey)
    return root
}

internal data class PairLink(
    val version: Int, val profile: String, val ip: String, val port: Int,
    val serverCa: String, val serverFingerprint: String, val id: String,
    val client: String, val issuer: String, val confirmed: Boolean
) {
    fun chain(publicKey: PublicKey): Array<X509Certificate> {
        val leaf = certificate(client)
        val root = certificate(issuer)
        require(root.basicConstraints >= 0 && root.keyUsage?.getOrNull(5) == true)
        require(root.subjectX500Principal == root.issuerX500Principal)
        require(leaf.basicConstraints < 0 && leaf.issuerX500Principal == root.subjectX500Principal)
        require(leaf.publicKey.encoded.contentEquals(publicKey.encoded))
        require(leaf.keyUsage?.getOrNull(0) == true && leaf.extendedKeyUsage == listOf(CLIENT_EKU))
        root.checkValidity()
        leaf.checkValidity()
        root.verify(root.publicKey)
        leaf.verify(root.publicKey)
        return arrayOf(leaf, root)
    }
}

internal fun PrivateKey.keystoreDigests(): Set<String> =
    KeyFactory.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
        .getKeySpec(this, KeyInfo::class.java).digests.toSet()

internal class DeviceKey(val privateKey: PrivateKey, val publicKey: PublicKey) {
    val identity: String get() = hash(publicKey.encoded)

    fun csr(): String {
        val signer = JcaContentSignerBuilder("SHA256withECDSA").build(privateKey)
        return encode(JcaPKCS10CertificationRequestBuilder(X500Name("CN=Habitline device"), publicKey).build(signer).encoded)
    }

    fun proof(fields: List<String>): String {
        val header = encode("""{"alg":"ES256","typ":"habitline-pairing+jws"}""".encodeToByteArray())
        val message = header + "." + encode(gson.toJson(fields).encodeToByteArray())
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(privateKey)
        signer.update(message.encodeToByteArray())
        // JCA returns DER integers. ES256 uses a fixed-width R || S representation.
        val pair = ASN1Sequence.getInstance(signer.sign())
        check(pair.size() == 2)
        val raw = ByteArray(64)
        for (part in 0..1) {
            val value = ASN1Integer.getInstance(pair.getObjectAt(part)).positiveValue.toByteArray()
            val offset = if (value.size == 33 && value[0] == 0.toByte()) 1 else 0
            val size = value.size - offset
            check(size in 1..32)
            value.copyInto(raw, (part + 1) * 32 - size, offset)
        }
        return message + "." + encode(raw)
    }
}

internal class PairingIdentity(context: Context) {
    private val directory = File(context.noBackupFilesDir, "wifi-pairing").apply {
        check(isDirectory || mkdir()) { "Pairing storage unavailable" }
    }
    private val installationFile = AtomicFile(File(directory, "installation"))
    private val linkFile = AtomicFile(File(directory, "link-v1.json"))

    fun installation(): String {
        if (installationFile.baseFile.exists()) {
            return read(installationFile, 64).also { require(idPattern.matches(it)) }
        }
        val id = UUID.randomUUID().toString()
        write(installationFile, id)
        return id
    }

    fun deviceKey(create: Boolean): DeviceKey {
        val alias = "habitline-pair-v1-" + installation()
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        if (!store.containsAlias(alias)) {
            check(create && !linkFile.baseFile.exists()) { "Paired key is unavailable" }
            val builder = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                // Conscrypt signs the TLS digest with NONEwithECDSA.
                .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE)
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply { initialize(builder.build()) }
                .generateKeyPair()
        }
        val key = store.getKey(alias, null) as? PrivateKey ?: error("Paired key is unavailable")
        val public = store.getCertificate(alias)?.publicKey ?: error("Paired key is unavailable")
        check(key.encoded == null) { "Keystore returned an exportable device key" }
        if (KeyProperties.DIGEST_NONE !in key.keystoreDigests()) throw PairFailure("key_unavailable")
        return DeviceKey(key, public)
    }

    fun link(): PairLink? {
        if (!linkFile.baseFile.exists()) return null
        return requireNotNull(gson.fromJson(read(linkFile, 12_288), PairLink::class.java)).also {
            require(it.version == 1 && idPattern.matches(it.id) && idPattern.matches(it.profile) &&
                privateIp(it.ip) && it.port in 1024..65535)
        }
    }

    fun save(link: PairLink) = write(linkFile, gson.toJson(link))

    fun forget() {
        val id = runCatching { read(installationFile, 64).also { require(idPattern.matches(it)) } }.getOrNull()
        if (id == null) installationFile.delete() else {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            store.deleteEntry("habitline-pair-v1-$id")
        }
        linkFile.delete()
    }

    private fun read(file: AtomicFile, limit: Int): String = file.openRead().use {
        require(it.channel.size() in 1L..limit.toLong())
        ByteArray(it.channel.size().toInt()).also { data -> java.io.DataInputStream(it).readFully(data) }
            .decodeToString(throwOnInvalidSequence = true)
    }

    private fun write(file: AtomicFile, text: String) {
        val output = file.startWrite()
        try {
            output.write(text.encodeToByteArray())
            file.finishWrite(output)
        } catch (error: Throwable) {
            file.failWrite(output)
            throw error
        }
    }
}
