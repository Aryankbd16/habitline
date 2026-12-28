package com.habitline.pairing

import com.google.gson.Gson
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.asn1.x509.BasicConstraints
import org.bouncycastle.asn1.x509.Extension
import org.bouncycastle.asn1.x509.KeyUsage
import org.bouncycastle.asn1.x509.ExtendedKeyUsage
import org.bouncycastle.asn1.x509.GeneralName
import org.bouncycastle.asn1.x509.GeneralNames
import org.bouncycastle.asn1.x509.KeyPurposeId
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.bouncycastle.pkcs.PKCS10CertificationRequest
import org.bouncycastle.operator.jcajce.JcaContentVerifierProviderBuilder
import org.junit.Assert.*
import org.junit.Test
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.cert.CertificateException
import java.util.Date
import java.util.UUID

class PairingIdentityTest {
    private fun keys() = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

    @Test fun csrAndBoundEs256ProofUseTheSameKey() {
        val pair = keys()
        val identity = DeviceKey(pair.private, pair.public)
        val csr = PKCS10CertificationRequest(bytes(identity.csr(), 2048))
        assertArrayEquals(pair.public.encoded, csr.subjectPublicKeyInfo.encoded)
        assertTrue(csr.isSignatureValid(JcaContentVerifierProviderBuilder().build(pair.public)))
        val fields = listOf("habitline-pairing-v1", "collect", "installation", "nonce", "claim")
        val proof = identity.proof(fields).split('.')
        assertEquals(3, proof.size)
        assertEquals(Gson().toJson(fields), bytes(proof[1], 512).decodeToString())
        val verifier = Signature.getInstance("SHA256withECDSAinP1363Format")
        verifier.initVerify(pair.public)
        verifier.update((proof[0] + "." + proof[1]).encodeToByteArray())
        assertTrue(verifier.verify(bytes(proof[2], 64)))
        verifier.initVerify(keys().public)
        verifier.update((proof[0] + "." + proof[1]).encodeToByteArray())
        assertFalse(verifier.verify(bytes(proof[2], 64)))
    }

    @Test fun serverTrustRequiresTheExactIpSanAndThePinnedChain() {
        val authority = keys()
        val laptop = keys()
        val rootName = X500Name("CN=Test authority")
        val ip = "192.168.0.42"
        val now = System.currentTimeMillis()
        val start = Date(now - 60_000)
        val end = Date(now + 60_000)
        val root = JcaX509v3CertificateBuilder(rootName, BigInteger.ONE, start, end, rootName, authority.public)
            .addExtension(Extension.basicConstraints, true, BasicConstraints(0))
            .addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.keyCertSign))
            .build(JcaContentSignerBuilder("SHA256withECDSA").build(authority.private)).encoded
        val trust = pinnedServerTrust(encode(root), hash(root), ip)
        fun leaf(san: GeneralName?, signer: java.security.PrivateKey = authority.private) =
            certificate(encode(JcaX509v3CertificateBuilder(rootName, BigInteger.TWO, start, end, X500Name("CN=$ip"), laptop.public)
                .addExtension(Extension.basicConstraints, true, BasicConstraints(false))
                .addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.digitalSignature))
                .addExtension(Extension.extendedKeyUsage, true, ExtendedKeyUsage(KeyPurposeId.id_kp_serverAuth))
                .apply { if (san != null) addExtension(Extension.subjectAlternativeName, false, GeneralNames(san)) }
                .build(JcaContentSignerBuilder("SHA256withECDSA").build(signer)).encoded))

        val exact = GeneralName(GeneralName.iPAddress, ip)
        trust.checkServerTrusted(arrayOf(leaf(exact)), "ECDHE_ECDSA")
        for (other in listOf(GeneralName(GeneralName.iPAddress, "192.168.0.43"), GeneralName(GeneralName.dNSName, ip), null)) {
            assertThrows(CertificateException::class.java) {
                trust.checkServerTrusted(arrayOf(leaf(other)), "ECDHE_ECDSA")
            }
        }
        assertThrows(CertificateException::class.java) {
            trust.checkServerTrusted(arrayOf(leaf(exact, keys().private)), "ECDHE_ECDSA")
        }
    }

    @Test fun offersRequirePrivateNumericAddressAndExactValidAnchor() {
        val pair = keys()
        val name = X500Name("CN=Test pairing root")
        val now = System.currentTimeMillis()
        val ca = JcaX509v3CertificateBuilder(name, BigInteger.ONE, Date(now - 60_000), Date(now + 60_000), name, pair.public)
            .addExtension(Extension.basicConstraints, true, BasicConstraints(0))
            .addExtension(Extension.keyUsage, true, KeyUsage(KeyUsage.keyCertSign))
            .build(JcaContentSignerBuilder("SHA256withECDSA").build(pair.private)).encoded
        val base = mapOf("v" to 1, "ip" to "192.168.0.42", "pair" to 36123, "device" to 34443,
            "offer" to UUID.randomUUID().toString(), "secret" to encode(ByteArray(32) { 1 }),
            "expires" to now + 100_000, "ca" to encode(ca), "fingerprint" to hash(ca))
        fun offer(fields: Map<String, Any>) = OFFER_PREFIX + encode(Gson().toJson(fields).encodeToByteArray())
        assertEquals("192.168.0.42", PairOffer.parse(offer(base)).ip)
        assertThrows(IllegalArgumentException::class.java) { PairOffer.parse(offer(base + ("fingerprint" to "a".repeat(64)))) }
        assertThrows(IllegalArgumentException::class.java) { PairOffer.parse(offer(base + ("expires" to now - 60_000))) }
        assertThrows(IllegalArgumentException::class.java) { PairOffer.parse(offer(base + ("ip" to "127.0.0.1"))) }
        assertFalse(privateIp("192.168.00.42"))
        assertFalse(privateIp("::ffff:192.168.0.42"))
        assertFalse(privateIp("localhost"))
        assertTrue(privateIp("10.2.0.44"))
    }
}
