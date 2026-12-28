package com.habitline.pairing

import android.content.Context
import android.content.ContextWrapper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.room.Room
import androidx.room.withTransaction
import com.google.gson.Gson
import com.google.gson.JsonObject
import com.habitline.backup.BackupStore
import com.habitline.data.HabitInput
import com.habitline.data.HabitRepository
import com.habitline.data.LocalHabit
import com.habitline.data.LocalProfile
import com.habitline.data.ScheduleRevision
import com.habitline.data.StorageMigration
import com.habitline.data.TrackerDatabase
import com.habitline.sync.ReplicaController
import com.habitline.sync.SyncCapture
import com.habitline.sync.SyncScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.Proxy
import java.net.Socket
import java.net.SocketException
import java.net.URL
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.Principal
import java.security.Signature
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.time.LocalDate
import java.util.UUID
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509KeyManager
import javax.net.ssl.TrustManagerFactory

@RunWith(AndroidJUnit4::class)
class PairingTransportTest {
    @Test fun androidKeystoreCompletesPinnedPairingAndCertificateRenewal() {
        val arguments = InstrumentationRegistry.getArguments()
        val port = requireNotNull(arguments.getString("pairingFixturePort")).toInt()
        val anchor = requireNotNull(arguments.getString("pairingFixtureAnchor"))
        val trusted = requireNotNull(arguments.getString("pairingFixtureFingerprint"))
        val control = controlTransport(port, anchor, trusted)
        val app = ApplicationProvider.getApplicationContext<Context>()
        val folder = File(app.noBackupFilesDir, UUID.randomUUID().toString()).also { assertTrue(it.mkdir()) }
        val context = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = folder }
        val identity = PairingIdentity(context)
        val install = identity.installation()
        val profile = UUID.randomUUID().toString()
        val events = mutableListOf<String>()
        val transport = PairingTransport(reportTls = { event ->
            events.add(event)
            Log.i("HabitlinePairingTest", event)
        }) { url -> url.openConnection(Proxy.NO_PROXY) as HttpsURLConnection }

        val legacyFolder = File(folder, "legacy").also { assertTrue(it.mkdir()) }
        val legacyContext = object : ContextWrapper(app) { override fun getNoBackupFilesDir(): File = legacyFolder }
        val legacyIdentity = PairingIdentity(legacyContext)
        val legacyInstall = legacyIdentity.installation()
        val legacyAlias = "habitline-pair-v1-$legacyInstall"
        val legacy = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
            initialize(KeyGenParameterSpec.Builder(legacyAlias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256).build())
        }.generateKeyPair()
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        try {
            compareLegacy(legacyIdentity, legacyInstall, DeviceKey(legacy.private, legacy.public), trusted, transport, control, events)
            assertArrayEquals(legacy.public.encoded, store.getCertificate(legacyAlias).publicKey.encoded)
            val key = identity.deviceKey(create = true)
            assertNull(key.privateKey.encoded)
            assertEquals(setOf(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_NONE), key.privateKey.keystoreDigests())
            val rawSignature = rawSign(key)
            assertTrue("New Keystore key must sign a precomputed TLS digest", rawSignature.isSuccess)
            assertTrue(Signature.getInstance("NONEwithECDSA").run {
                initVerify(key.publicKey)
                update(rawDigest)
                verify(rawSignature.getOrThrow())
            })
            Log.i("HabitlinePairingTest", "compatible digests=${key.privateKey.keystoreDigests()} rawSigning=success")
            verifyPairing(context, install, profile, key, trusted, port, transport, control, store)
        } finally {
            store.deleteEntry(legacyAlias)
            identity.forget()
            check(folder.deleteRecursively())
        }
    }

    private fun compareLegacy(
        identity: PairingIdentity,
        install: String,
        key: DeviceKey,
        trusted: String,
        transport: PairingTransport,
        control: (String, Map<String, String>?) -> JsonObject,
        events: MutableList<String>
    ) {
        assertNull(key.privateKey.encoded)
        assertEquals(setOf(KeyProperties.DIGEST_SHA256), key.privateKey.keystoreDigests())
        assertEquals("key_unavailable", assertThrows(PairFailure::class.java) { identity.deviceKey(create = true) }.code)
        val failure = checkNotNull(rawSign(key).exceptionOrNull())
        val causeTypes = generateSequence(failure) { it.cause }.joinToString(" -> ") { it.javaClass.simpleName }
        Log.i("HabitlinePairingTest", "legacy digests=${key.privateKey.keystoreDigests()} rawSigning=$causeTypes")
        val offer = offer(control("legacy-offer", null), trusted)
        val link = enroll(offer, key, install, UUID.randomUUID().toString(), transport, control, "legacy-approve")
        events.clear()
        assertThrows(SSLHandshakeException::class.java) { transport.status(link, key) }
        assertTrue("Legacy client certificate must have been selected", events.any { it.endsWith("alias=habitline") })
        assertTrue("Conscrypt must have obtained the legacy key", "privateKeyReturned=true" in events)
        control("legacy-cancel", emptyMap())
    }

    private fun verifyPairing(
        context: Context,
        install: String,
        profile: String,
        key: DeviceKey,
        trusted: String,
        port: Int,
        transport: PairingTransport,
        control: (String, Map<String, String>?) -> JsonObject,
        store: KeyStore
    ) {
        val offer = offer(control("offer", null), trusted)
        val link = enroll(offer, key, install, profile, transport, control, "approve")
        val certificate = store.getCertificate("habitline-pair-v1-$install") as X509Certificate
        val untrusted = PairKeyManager(key, arrayOf(certificate))
        val forcedUntrusted = object : X509KeyManager by untrusted {
            override fun chooseClientAlias(types: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) = "habitline"
        }
        assertThrows(SSLHandshakeException::class.java) { deviceSocket(link, null).close() }
        assertThrows(SSLHandshakeException::class.java) { deviceSocket(link, forcedUntrusted).close() }
        val status = transport.status(link, key)
        assertEquals(link.id, status.text("id"))
        assertEquals(key.identity, status.text("identity"))

        // Persist through the production format while the bridge uses a loopback-only endpoint.
        PairingIdentity(context).save(link.copy(ip = "192.168.1.12", confirmed = true))
        val reopened = PairingIdentity(context)
        assertEquals(install, reopened.installation())
        val reopenedKey = reopened.deviceKey(create = false)
        assertEquals(key.identity, reopenedKey.identity)
        assertEquals(link.id, reopened.link()?.id)
        assertEquals(link.id, transport.status(link, reopenedKey).text("id"))

        verifyReplicaSync(context, link.copy(confirmed = true), reopenedKey, transport, control)
        verifyReplicaMemory(context,link.copy(confirmed = true),reopenedKey,control)

        control("advance", emptyMap())
        val renewed = transport.renew(link, reopenedKey)
        assertEquals(link.id, renewed.text("id"))
        assertEquals(link.issuer, renewed.text("issuer"))
        val next = link.copy(client = renewed.text("certificate"))
        assertEquals(key.identity, transport.status(next, reopenedKey).text("identity"))
        val retired = assertThrows(PairFailure::class.java) { transport.status(link, reopenedKey) }
        assertEquals("unregistered", retired.code)
        assertThrows(java.io.IOException::class.java) { control("foreign-revoke", mapOf("id" to link.id)) }
        assertEquals(key.identity, transport.status(next, reopenedKey).text("identity"))
        deviceSocket(next, PairKeyManager(reopenedKey, next.chain(reopenedKey.publicKey))).use { socket ->
            val reader = socket.inputStream.bufferedReader()
            repeat(2) {
                socket.outputStream.write(("GET /v1/device/status HTTP/1.1\r\nHost: ${next.ip}:${next.port}\r\n" +
                    "Connection: keep-alive\r\n\r\n").encodeToByteArray())
                assertEquals("HTTP/1.1 200 OK", reader.readLine())
                val headers = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                assertTrue(headers.any { it.equals("Transfer-Encoding: chunked", ignoreCase = true) })
                val chunkSize = reader.readLine().toInt(16)
                val body = buildString { repeat(chunkSize) { append(reader.read().also { check(it >= 0) }.toChar()) } }
                assertEquals("", reader.readLine())
                assertEquals("0", reader.readLine())
                assertEquals("", reader.readLine())
                assertEquals(link.id, parseObject(body).text("id"))
            }
            control("revoke", mapOf("id" to link.id))
            try { assertEquals(-1, reader.read()) } catch (_: SocketException) { /* The server reset the revoked connection. */ }
        }
        assertEquals("revoked", assertThrows(PairFailure::class.java) { transport.status(next, reopenedKey) }.code)
        control("restart", emptyMap())
        assertEquals("revoked", assertThrows(PairFailure::class.java) { transport.status(next, reopenedKey) }.code)
        val wrongPin = offer.copy(fingerprint = "0".repeat(64))
        assertThrows(IllegalArgumentException::class.java) {
            transport.enrollment(wrongPin, "challenge", mapOf("offer" to offer.id, "secret" to offer.secret))
        }
        // The fixture keeps the same trust anchor but presents a leaf for a different IP.
        control("wrong-san", emptyMap())
        assertThrows(SSLHandshakeException::class.java) {
            transport.status(next.copy(port = port), reopenedKey)
        }
    }

    private fun verifyReplicaMemory(context: Context, link: PairLink, key: DeviceKey,
        control: (String, Map<String, String>?) -> JsonObject) = runBlocking {
        val transport = PairingTransport { url -> url.openConnection(Proxy.NO_PROXY) as HttpsURLConnection }
        val date = "2026-01-01"
        val stamp = "2026-01-01T00:00:00Z"
        for (size in listOf(100,1000,10000)) {
            control("scale-start",mapOf("size" to size.toString()))
            val profile = link.profile
            val file = "f3-scale-${UUID.randomUUID()}.db"
            val db = Room.databaseBuilder(context,TrackerDatabase::class.java,file).build()
            try {
                db.withTransaction {
                    val tracker = db.tracker()
                    tracker.insert(LocalProfile(profile,"Scale fixture",stamp))
                    tracker.insert(StorageMigration("shared-prefs-v1",profile,stamp,null))
                    repeat(size / 2) { i ->
                        val id = "phone-$size-$i"
                        tracker.insert(LocalHabit(id,profile,"Phone $i","⭐",stamp,stamp))
                        tracker.insert(ScheduleRevision("schedule-$id",id,date,date,127,1.0))
                    }
                }
                val backup = BackupStore(db,context.noBackupFilesDir)
                val controller = ReplicaController(db,backup,transport)
                suspend fun transfer(scope: SyncScope) {
                    repeat(256) { if (controller.synchronize(scope,link,key).complete) return }
                    error("Replica transfer did not converge")
                }
                val probe = ReplicaMemoryProbe(size)
                val review = probe.measure("preview") { controller.preview(link,key,false) }
                assertEquals(size.toLong() / 2,review.upload)
                assertEquals(size.toLong() / 2,review.download)
                val scope = probe.measure("initial-approval") { controller.confirm(link,key,review) }
                probe.measure("upload-download-ack") { transfer(scope) }
                assertEquals(size,control("scale-count",emptyMap()).get("count").asInt)
                assertEquals(size.toLong(),db.withTransaction {
                    db.openHelper.writableDatabase.query("SELECT count(*) FROM habits").use { check(it.moveToFirst()); it.getLong(0) }
                })

                val disputed = "laptop-$size-0"
                probe.measure("conflict") {
                    HabitRepository(context,db).updateHabit(disputed,HabitInput("Phone conflict",LocalDate.parse(date),points = 1.0))
                    control("scale-conflict",emptyMap())
                    transfer(scope)
                    val conflict = requireNotNull(controller.conflict(link,key,0))
                    assertEquals("Phone conflict",conflict.candidate.json.getAsJsonObject("record").getAsJsonObject("data").text("name"))
                    controller.resolve(link,key,conflict)
                    assertEquals("Laptop conflict",db.withTransaction { db.tracker().habit(disputed)?.name })
                }
                probe.measure("broad-capture") {
                    SyncCapture(db,backup).write {
                        db.openHelper.writableDatabase.execSQL("""UPDATE habits SET description='Broad capture'
                            WHERE id IN (SELECT id FROM habits ORDER BY id LIMIT 17)""")
                    }
                    assertEquals(17L,controller.pendingCount(scope))
                }
                transfer(scope)
                val received = control("scale-count",emptyMap()).get("receipts").asLong
                probe.measure("cursor-recovery") {
                    val recovery = controller.preview(link,key,true)
                    val next = controller.confirm(link,key,recovery)
                    assertNotEquals(scope.session,next.session)
                    assertTrue(runCatching { controller.synchronize(scope,link,key) }.isFailure)
                    assertTrue(control("scale-count",emptyMap()).get("receipts").asLong >= received)
                    controller.synchronize(next,link,key)
                    assertNotNull(controller.checkpoint(next)?.cursor)
                }
            } finally {
                db.close()
                context.deleteDatabase(file)
            }
        }
    }

    private fun verifyReplicaSync(
        context: Context, link: PairLink, key: DeviceKey, transport: PairingTransport,
        control: (String, Map<String, String>?) -> JsonObject
    ) = runBlocking {
        val file = "f3-replica-${UUID.randomUUID()}.db"
        var db = Room.databaseBuilder(context,TrackerDatabase::class.java,file).build()
        val date = LocalDate.parse("2026-01-01")
        val stamp = "2026-01-01T00:00:00Z"
        fun writer() = HabitRepository(context,db)
        fun controller() = ReplicaController(db,BackupStore(db,context.noBackupFilesDir),transport)
        fun writeLaptop(id: String, name: String) { control("tracker-write",mapOf("id" to id,"name" to name)) }
        fun laptopName(id: String) = control("tracker-habit",mapOf("id" to id)).get("name")
        suspend fun phoneName(id: String) = db.withTransaction { db.tracker().habit(id)?.name }
        try {
            db.withTransaction {
                db.tracker().insert(LocalProfile(link.profile,"Test profile",stamp))
                db.tracker().insert(StorageMigration("shared-prefs-v1",link.profile,stamp,null))
            }
            val laptop = UUID.randomUUID().toString()
            val phone = UUID.randomUUID().toString()
            writeLaptop(laptop,"Laptop baseline")
            val weekdays = 42
            writer().addHabit(phone,HabitInput("Phone baseline",date,weekdayMask = weekdays,points = 1.0))
            val review = controller().preview(link,key,false)
            assertEquals(1L,review.upload)
            assertEquals(1L,review.download)
            assertTrue(laptopName(phone).isJsonNull)
            assertNull(phoneName(laptop))
            val scope = controller().confirm(link,key,review)
            control("fail-next-push",emptyMap())
            assertEquals("sync_error", runCatching { controller().synchronize(scope,link,key) }
                .exceptionOrNull().let { (it as PairFailure).code })
            assertEquals("Phone baseline",laptopName(phone).asString)
            db.close()
            db = Room.databaseBuilder(context,TrackerDatabase::class.java,file).build()
            assertTrue(controller().synchronize(scope,link,key).complete)
            assertEquals("Laptop baseline",phoneName(laptop))
            assertEquals("Phone baseline",laptopName(phone).asString)
            assertEquals(2,control("tracker-habit",mapOf("id" to phone)).get("count").asInt)
            writeLaptop(phone, "Laptop renamed fixed habit")
            assertTrue(controller().synchronize(scope,link,key).complete)
            assertEquals("Laptop renamed fixed habit",phoneName(phone))
            assertEquals(weekdays, writer().snapshot().latestSchedule(phone)?.weekdayMask)
            assertNull(writer().snapshot().latestSchedule(laptop)?.frequency)

            writer().updateHabit(phone,HabitInput("Phone edit",date,points = 1.0))
            writeLaptop(laptop,"Laptop edit")
            control("fail-next-pull",emptyMap())
            assertTrue(runCatching { controller().synchronize(scope,link,key) }.isFailure)
            assertEquals("Phone edit",laptopName(phone).asString)
            assertEquals("Laptop baseline",phoneName(laptop))
            assertTrue(controller().synchronize(scope,link,key).complete)
            assertEquals("Laptop edit",phoneName(laptop))

            writer().updateHabit(laptop,HabitInput("Concurrent phone edit",date,points = 1.0))
            writeLaptop(laptop,"Concurrent laptop edit")
            assertEquals(1L,controller().synchronize(scope,link,key).conflicts)
            assertEquals("Concurrent phone edit",phoneName(laptop))
            val conflict = assertNotNullValue(controller().conflict(link,key,0))
            controller().resolve(link,key,conflict)
            assertNull(controller().conflict(link,key,0))
            assertEquals("Concurrent laptop edit",phoneName(laptop))

            val today = LocalDate.now()
            writer().setCompleted(laptop,today,true)
            assertTrue(controller().synchronize(scope,link,key).complete)
            val marked = control("tracker-habit",mapOf("id" to laptop))
            assertEquals(1,marked.get("completions").asInt)
            assertEquals(10,marked.get("xp").asInt)
            control("tracker-write",mapOf("id" to laptop,"remove" to "true"))
            assertTrue(controller().synchronize(scope,link,key).complete)
            assertNull(phoneName(laptop))
            val deleted = control("tracker-habit",mapOf("id" to laptop))
            assertTrue(deleted.get("name").isJsonNull)
            assertEquals(0,deleted.get("completions").asInt)
            assertEquals(0,deleted.get("xp").asInt)
            db.withTransaction {
                assertTrue(db.tracker().habitCompletionsPage(laptop,1).isEmpty())
                assertEquals(0,db.progress().events(link.profile).filter { it.habitId == laptop }.sumOf { it.amount })
                db.openHelper.writableDatabase.query("PRAGMA foreign_key_check").use { assertFalse(it.moveToFirst()) }
            }
            writer().deleteHabit(phone)
            assertTrue(controller().synchronize(scope,link,key).complete)
            assertTrue(laptopName(phone).isJsonNull)
            assertEquals(0,control("tracker-habit",mapOf("id" to phone)).get("count").asInt)

            val flexible = UUID.randomUUID().toString()
            val weekly = com.habitline.data.FrequencyTarget(com.habitline.data.FrequencyPeriod.WEEK, 4)
            val monthly = com.habitline.data.FrequencyTarget(com.habitline.data.FrequencyPeriod.MONTH, 12)
            val reminders = com.habitline.data.ReminderSettings(
                listOf(java.time.LocalTime.of(8, 0), java.time.LocalTime.of(18, 30)), weekdays
            )
            writer().addHabit(flexible, HabitInput("Weekly practice", date, frequency = weekly))
            writer().saveReminder(flexible, reminders)
            writer().setCompleted(flexible, today, true)
            val mark = writer().snapshot().completions.single { it.habitId == flexible }
            val focus = com.habitline.widget.FocusWidgets
            for (target in listOf(weekly, monthly)) {
                if (target == monthly) writer().updateHabit(flexible, HabitInput("Monthly practice", date, frequency = target))
                assertTrue(controller().synchronize(scope, link, key).complete)
                val onLaptop = control("tracker-habit", mapOf("id" to flexible))
                assertEquals(1, onLaptop.get("completions").asInt)
                assertEquals(10, onLaptop.get("xp").asInt)
                val laptopTitle = "Laptop ${target.period.name.lowercase()} practice"
                // This laptop-side edit captures a fresh record from SQLite using the normal serializer.
                writeLaptop(flexible, laptopTitle)
                assertTrue(controller().synchronize(scope, link, key).complete)
                val after = writer().snapshot()
                assertEquals(laptopTitle, phoneName(flexible))
                assertEquals(target, after.latestSchedule(flexible)?.frequency)
                assertEquals(mark, after.completions.single { it.habitId == flexible })
                assertEquals(10, after.progress.events.filter { it.habitId == flexible }.sumOf { it.amount })
                assertEquals(reminders, after.reminders[flexible]?.settings)
                assertEquals(laptopTitle, focus.items("habit", after).single { it.id == flexible }.name)
            }
            control("tracker-write", mapOf("id" to flexible, "remove" to "true"))
            assertTrue(controller().synchronize(scope, link, key).complete)
            assertFalse(focus.items("habit", writer().snapshot()).any { it.id == flexible })
        } finally {
            db.close()
            context.deleteDatabase(file)
        }
    }

    private fun <T : Any> assertNotNullValue(value: T?): T {
        assertNotNull(value)
        return requireNotNull(value)
    }

    private fun offer(payload: JsonObject, trusted: String): PairOffer {
        // The HTTPS fixture uses emulator loopback. Exercise the scanner's separate
        // LAN payload parser with a fresh synthetic offer through the real QR codec.
        val qrPayload = payload.deepCopy().apply {
            addProperty("ip", "192.168.1.8")
            addProperty("expires", System.currentTimeMillis() + 90_000)
        }
        val code = OFFER_PREFIX + encode(qrPayload.toString().encodeToByteArray())
        fun decodeImage(value: String, hint: com.google.zxing.DecodeHintType): String {
            val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(value, com.google.zxing.BarcodeFormat.QR_CODE, 0, 0)
        // Render whole modules at a fixed sampling density regardless of offer size.
            val width = matrix.width * 8
            val pixels = IntArray(width * width) { i ->
                if (matrix[(i % width) / 8, (i / width) / 8]) android.graphics.Color.BLACK else android.graphics.Color.WHITE
            }
            val bitmap = com.google.zxing.BinaryBitmap(com.google.zxing.common.HybridBinarizer(
                com.google.zxing.RGBLuminanceSource(width, width, pixels)))
            return com.google.zxing.qrcode.QRCodeReader().decode(bitmap, mapOf(hint to true)).text
        }
        val detectorSample = "Habitline camera decoder fixture"
        assertEquals(detectorSample, decodeImage(detectorSample, com.google.zxing.DecodeHintType.TRY_HARDER))
        val decoded = decodeImage(code, com.google.zxing.DecodeHintType.PURE_BARCODE)
        // Avoid logging the one-time pairing payload on assertion failure.
        assertTrue("QR payload must round-trip exactly", code == decoded)
        val scanned = PairOffer.parse(decoded)
        assertEquals(trusted, scanned.fingerprint)
        assertEquals(payload.text("offer"), scanned.id)
        val offer = PairOffer(payload.text("ip"), payload.number("pair").toInt(), payload.number("device").toInt(),
            payload.text("offer"), payload.text("secret"), payload.number("expires"), payload.text("ca"), payload.text("fingerprint"))
        assertEquals(trusted, offer.fingerprint)
        return offer
    }

    private fun enroll(
        offer: PairOffer,
        key: DeviceKey,
        install: String,
        profile: String,
        transport: PairingTransport,
        control: (String, Map<String, String>?) -> JsonObject,
        approval: String
    ): PairLink {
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
        control(approval, lookup + mapOf("code" to claim.text("code")))
        val collection = transport.enrollment(offer, "collection", lookup).text("nonce")
        val proof = key.proof(proofFields("collect", offer, collection, install, profile, digest, claim.text("claim")))
        val issued = transport.enrollment(offer, "certificate", lookup + mapOf("proof" to proof))
        val retryNonce = transport.enrollment(offer, "collection", lookup).text("nonce")
        val retryProof = key.proof(proofFields("collect", offer, retryNonce, install, profile, digest, claim.text("claim")))
        assertEquals(issued, transport.enrollment(offer, "certificate", lookup + mapOf("proof" to retryProof)))
        val link = PairLink(1, profile, offer.ip, offer.devicePort, offer.ca, offer.fingerprint, issued.text("id"),
            issued.text("certificate"), issued.text("issuer"), false)
        assertArrayEquals(key.publicKey.encoded, link.chain(key.publicKey).first().publicKey.encoded)
        return link
    }

    private val rawDigest = ByteArray(32) { it.toByte() }

    private fun rawSign(key: DeviceKey) = runCatching {
        Signature.getInstance("NONEwithECDSA").run {
            initSign(key.privateKey)
            update(rawDigest)
            sign()
        }
    }

    private fun deviceSocket(link: PairLink, keys: X509KeyManager?): SSLSocket {
        val trust = pinnedServerTrust(link.serverCa, link.serverFingerprint, link.ip)
        val tls = SSLContext.getInstance("TLSv1.2").apply { init(keys?.let { arrayOf(it) }, arrayOf(trust), null) }
        val socket = tls.socketFactory.createSocket(link.ip, link.port) as SSLSocket
        try {
            socket.soTimeout = 5000
            socket.startHandshake()
            Log.i("HabitlinePairingTest", "protocol=${socket.session.protocol} cipher=${socket.session.cipherSuite}")
            return socket
        } catch (error: Exception) {
            socket.close()
            throw error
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
