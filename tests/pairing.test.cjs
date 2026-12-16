const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const tls = require('node:tls')
const { test } = require('node:test')
const Database = require('better-sqlite3')
require('reflect-metadata')
const { Pkcs10CertificateRequestGenerator } = require('@peculiar/x509')
const { pairingService } = require('../server/pairing.cjs')
const { browserBoundary, privateIp, sameSubnet } = require('../server/pairing-network.cjs')
const { canonicalDeviceKey, fingerprint, token, JWS_HEADER, loadAuthorities, clientCertificate, readCsr } = require('../server/pairing-certificates.cjs')
const { pairingStore } = require('../server/pairing-store.cjs')
const { syncStore } = require('../server/sync-store.cjs')

const DAY = 86_400_000
const profile = crypto.randomUUID()
const owner = 'owner-fixture'
const other = 'other-fixture'
const selected = { name: 'Isolated fixture', ip: '127.0.0.1', prefix: 24 }
const offerFields = (offer, purpose, nonce, device, claim) =>
  ['habitline-pairing-v1', purpose, offer.fingerprint, offer.offer, nonce, device.installation, profile, device.digest,
    ...(claim ? [claim] : [])]

test('display returns the same QR and manual offer only to its owner while open', async () => {
  const f = await fixture()
  const unavailable = { pairingCode: 'offer_unavailable' }
  try {
    const first = await f.service.start(owner)
    const id = first.offer.id
    const restored = await f.service.display(owner, id)
    assert.ok(first.manual === restored.manual && first.qr === restored.qr)
    const expectedQr = await require('qrcode').toDataURL(restored.manual, { errorCorrectionLevel: 'M', margin: 4, width: 480 })
    assert.ok(restored.qr === expectedQr, 'displayed QR encodes the Android manual payload')
    const payload = JSON.parse(Buffer.from(restored.manual.slice('habitline-pair:v1:'.length), 'base64url'))
    assert.deepEqual(Object.keys(payload).sort(), ['ca','device','expires','fingerprint','ip','offer','pair','secret','v'])
    assert.equal(payload.offer, id)
    assert.equal(payload.fingerprint, fingerprint(Buffer.from(payload.ca, 'base64url')))
    await assert.rejects(f.service.display(other, id), unavailable)
    f.service.cancel(owner, id)
    await assert.rejects(f.service.display(owner, id), unavailable)
    const next = await f.service.start(owner)
    assert.ok(next.qr !== first.qr && next.manual !== first.manual)
    f.advance(next.offer.expires - f.now())
    await assert.rejects(f.service.display(owner, next.offer.id), unavailable)
  } finally { await f.close() }
})

async function device() {
  const keys = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const privateKey = crypto.KeyObject.from(keys.privateKey)
  const request = await Pkcs10CertificateRequestGenerator.create({
    keys, name: 'CN=Habitline device', signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
  }, crypto.webcrypto)
  const csr = Buffer.from(request.rawData).toString('base64url')
  return {
    privateKey, csr, installation: crypto.randomUUID(), digest: fingerprint(Buffer.from(csr, 'base64url')),
    proof(fields) {
      const data = JWS_HEADER + '.' + Buffer.from(JSON.stringify(fields)).toString('base64url')
      const signature = crypto.sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' })
      return data + '.' + signature.toString('base64url')
    },
    credential(certificate, issuer) {
      const pem = data => new crypto.X509Certificate(Buffer.from(data, 'base64url')).toString()
      return { cert: pem(certificate) + (issuer ? pem(issuer) : ''), key: privateKey.export({ format: 'pem', type: 'pkcs8' }) }
    },
  }
}

async function fixture(verifyCsr, syncEnabled = false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'habitline-f2-tls-'))
  const db = new Database(path.join(directory, 'fixture.db'))
  db.pragma('foreign_keys=ON')
  db.exec('CREATE TABLE users(id TEXT PRIMARY KEY)')
  db.prepare('INSERT INTO users VALUES (?)').run(owner)
  db.prepare('INSERT INTO users VALUES (?)').run(other)
  let present = true
  let onPresenceCheck
  let now = Math.floor(Date.now() / 1000) * 1000 + 321 - 6 * DAY
  const adapter = {
    async list() { return present ? [selected] : [] },
    present() {
      const callback = onPresenceCheck
      onPresenceCheck = undefined
      callback?.()
      return present
    },
    permits: (_, remote) => remote === '127.0.0.1',
  }
  const init = () => {
    let sync
    if (syncEnabled) {
      pairingStore(db)
      sync = syncStore(db, { apply: () => null, clock: () => now })
    }
    return pairingService({ db, dataDir: directory, adapter, devicePort: 0, clock: () => now, verifyCsr, sync })
  }
  let service = init()
  await service.enable(owner, { name: selected.name, ip: selected.ip })
  return {
    db, directory, get service() { return service }, advance(ms) { now += ms }, now: () => now,
    disconnect() { present = false },
    nextPresenceCheck() { return new Promise(resolve => { onPresenceCheck = resolve }) },
    async restart() {
      service.close()
      service = init()
      try { await service.enable(owner, { name: selected.name, ip: selected.ip }) } catch (error) {
        if (error.pairingCode !== 'busy') throw error
      }
      const end = Date.now() + 8000
      while ((await service.summary(owner)).state !== 'available' && Date.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.equal((await service.summary(owner)).state, 'available')
    },
    async close() { service.close(); db.close(); await fs.rm(directory, { recursive: true, force: true }) },
  }
}

function send(offer, role, suffix, body, settings = {}) {
  const { ca, beforeBodyCompletes, rawBody, ...options } = settings
  return new Promise((resolve, reject) => {
    const payload = rawBody ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)))
    const request = https.request({
      host: selected.ip, port: offer[role], path: '/v1/' + (role === 'pair' ? 'pair' : 'device') + '/' + suffix,
      ca: ca ?? new crypto.X509Certificate(Buffer.from(offer.ca, 'base64url')).toString(),
      minVersion: 'TLSv1.2', method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      ...options,
    }, response => {
      const chunks = []
      response.on('data', data => chunks.push(data))
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)), socket: request.socket }))
      response.on('error', reject)
    })
    request.setTimeout(3500, () => request.destroy(new Error('request timeout')))
    request.on('error', reject)
    if (beforeBodyCompletes) {
      request.write(payload.subarray(0, 1))
      beforeBodyCompletes.then(() => request.end(payload.subarray(1)), error => request.destroy(error))
    } else request.end(payload)
  })
}

test('sync transport accepts only the current approved certificate and validates bounded request data', { timeout: 30_000 }, async () => {
  const f = await fixture(undefined, true)
  const keep = new https.Agent({ keepAlive: true })
  try {
    const offer = await start(f.service)
    const client = await device()
    const { claim: accepted } = await claim(offer, client)
    const claimId = accepted.body.claim
    f.service.approve(owner, offer.offer, { code: accepted.body.code, claim: claimId })
    const nonce = (await send(offer, 'pair', 'collection', { claim: claimId })).body.nonce
    const { body: issued } = await send(offer, 'pair', 'certificate', {
      claim: claimId, proof: client.proof(offerFields(offer, 'collect', nonce, client, claimId)),
    })
    const auth = { ...client.credential(issued.certificate, issued.issuer), agent: keep }
    const path = '/sync/v1/status'
    await assert.rejects(send(offer, 'device', 'status', { version: 1 }, { path }))
    assert.equal((await send(offer, 'device', 'status', { version: 1 }, { ...auth, path })).status, 403)
    assert.equal((await send(offer, 'device', 'status', undefined, auth)).status, 200)
    const allowed = await send(offer, 'device', 'status', { version: 1 }, { ...auth, path })
    assert.equal(allowed.status, 200)
    assert.equal(allowed.body.initialConfirmationRequired, true)
    assert.equal((await send(offer, 'device', 'status', { version: 2 }, { ...auth, path })).body.code, 'unsupported_sync_version')
    assert.equal((await send(offer, 'device', 'status', { version: 1, account: other }, { ...auth, path })).status, 400)
    assert.equal((await send(offer, 'device', 'status', { version: 1, device: crypto.randomUUID() }, { ...auth, path })).status, 400)
    assert.equal((await send(offer, 'device', 'status', undefined, {
      ...auth, path, rawBody: Buffer.from('{"version":1,"version":2}'),
    })).status, 400)
    assert.equal((await send(offer, 'device', 'status', { version: 1, extra: 'x'.repeat(256 * 1024) }, { ...auth, path })).status, 413)
    const same = await send(offer, 'device', 'status', { version: 1 }, { ...auth, path })
    f.db.prepare('UPDATE pairing_devices SET revoked=? WHERE id=?').run(f.now(), issued.id)
    const refused = await send(offer, 'device', 'status', { version: 1 }, { ...auth, path })
    assert.equal(refused.socket, same.socket)
    assert.equal(refused.status, 403)
  } finally {
    keep.destroy()
    await f.close()
  }
})

async function start(service, account = owner) {
  const { manual } = await service.start(account)
  assert.match(manual, /^habitline-pair:v1:/)
  return JSON.parse(Buffer.from(manual.split(':').at(-1), 'base64url'))
}

async function claimBody(offer, client) {
  const challenge = await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret })
  assert.equal(challenge.status, 200)
  return { offer: offer.offer, secret: offer.secret, installation: client.installation, profile, name: 'Test Android',
    csr: client.csr, proof: client.proof(offerFields(offer, 'claim', challenge.body.nonce, client)) }
}

async function claim(offer, client, override = {}, repeat = false) {
  const body = { ...await claimBody(offer, client), ...override }
  const requests = [send(offer, 'pair', 'claim', body)]
  if (repeat) requests.push(send(offer, 'pair', 'claim', body))
  const results = await Promise.all(requests)
  return repeat ? { results, body } : { claim: results[0], body }
}

test('pairing uses verified TLS, explicit approval, mTLS activation, renewal, account isolation and durable revocation', { timeout: 30_000 }, async () => {
  const f = await fixture()
  const keep = new https.Agent({ keepAlive: true })
  try {
    const offer = await start(f.service)
    assert.equal(offer.ip, '127.0.0.1')
    const client = await device()
    const { claim: accepted, body } = await claim(offer, client)
    assert.equal(accepted.status, 200)
    const claimId = accepted.body.claim
    assert.equal((await send(offer, 'pair', 'claim', body)).status, 404)
    assert.deepEqual((await send(offer, 'pair', 'collection', { claim: claimId })).body, { state: 'awaiting' })
    await assert.rejects(f.service.display(owner, offer.offer), { pairingCode: 'offer_unavailable' })
    assert.equal((await send(offer, 'pair', 'certificate', { claim: claimId, proof: '' })).status, 409)
    assert.throws(() => f.service.approve(other, offer.offer, { code: accepted.body.code, claim: claimId }))
    assert.throws(() => f.service.approve(owner, offer.offer, { code: (Number(accepted.body.code) + 1).toString().padStart(6, '0').slice(-6), claim: claimId }))
    f.service.approve(owner, offer.offer, { code: accepted.body.code, claim: claimId })

    let nonce = (await send(offer, 'pair', 'collection', { claim: claimId })).body.nonce
    const collect = { claim: claimId, proof: client.proof(offerFields(offer, 'collect', nonce, client, claimId)) }
    const { body: issued } = await send(offer, 'pair', 'certificate', collect)
    assert.equal((await send(offer, 'pair', 'certificate', collect)).status, 409)
    nonce = (await send(offer, 'pair', 'collection', { claim: claimId })).body.nonce
    assert.deepEqual((await send(offer, 'pair', 'certificate', {
      claim: claimId, proof: client.proof(offerFields(offer, 'collect', nonce, client, claimId)),
    })).body, issued)
    assert.equal((await f.service.summary(owner)).devices[0].paired, null)
    assert.deepEqual((await f.service.summary(other)).devices, [])
    await assert.rejects(send(offer, 'device', 'status'))
    await assert.rejects(send(offer, 'device', 'renew', {}))
    const auth = client.credential(issued.certificate, issued.issuer)
    assert.equal((await send(offer, 'device', 'renew', {}, auth)).status, 403)
    const linked = await send(offer, 'device', 'status', undefined, auth)
    assert.equal(linked.body.id, issued.id)
    assert.equal(linked.body.identity, accepted.body.identity)

    f.advance(5.5 * DAY)
    const renewed = (await send(offer, 'device', 'renew', {}, auth)).body
    assert.equal(renewed.id, issued.id)
    assert.equal(renewed.issuer, issued.issuer)
    assert.notEqual(renewed.certificate, issued.certificate)
    assert.equal((await send(offer, 'device', 'status', undefined, auth)).status, 200)
    const renewedAuth = client.credential(renewed.certificate, renewed.issuer)
    assert.equal((await send(offer, 'device', 'status', undefined, renewedAuth)).body.identity, accepted.body.identity)
    assert.equal((await send(offer, 'device', 'status', undefined, auth)).status, 403)
    await f.restart()
    const persistent = await send(offer, 'device', 'status', undefined, { ...renewedAuth, agent: keep })
    assert.equal(persistent.status, 200)
    const reused = await send(offer, 'device', 'status', undefined, { ...renewedAuth, agent: keep })
    assert.equal(reused.socket, persistent.socket)
    assert.throws(() => f.service.revoke(other, issued.id))
    f.service.revoke(owner, issued.id)
    await new Promise(resolve => persistent.socket.once('close', resolve))
    assert.equal((await send(offer, 'device', 'status', undefined, renewedAuth)).body.code, 'revoked')
    await f.restart()
    assert.equal((await send(offer, 'device', 'status', undefined, renewedAuth)).body.code, 'revoked')
  } finally { keep.destroy(); await f.close() }
})

test('enrollment rejects mismatched trust, SAN, proof, unregistered credentials, reused and expired offers', { timeout: 30_000 }, async () => {
  const f = await fixture()
  try {
    const offer = await start(f.service)
    const client = await device()
    const credentials = await loadAuthorities(path.join(f.directory, 'pairing-identity'), f.now())
    const unauthorized = await clientCertificate(credentials.client, crypto.createPublicKey(client.privateKey), f.now())
    assert.equal((await send(offer, 'device', 'status', undefined, client.credential(unauthorized.certificate))).body.code, 'unregistered')
    await assert.rejects(send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret }, { ca: credentials.client.pem }))
    await assert.rejects(send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret }, {
      checkServerIdentity: (_, certificate) => tls.checkServerIdentity('127.0.0.2', certificate),
    }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    const expired = await clientCertificate(credentials.client, crypto.createPublicKey(client.privateKey), Date.now() - 8 * DAY)
    await assert.rejects(send(offer, 'device', 'status', undefined, client.credential(expired.certificate)))
    const invalidKey = (await device()).privateKey
    await assert.rejects(send(offer, 'device', 'status', undefined, {
      ...client.credential(unauthorized.certificate), key: invalidKey.export({ type: 'pkcs8', format: 'pem' }),
    }))
    assert.equal((await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: token() })).status, 403)
    assert.equal((await claim(offer, client, { csr: 'invalid' })).claim.body.code, 'csr_rejected')
    assert.equal((await claim(offer, client, { proof: 'invalid' })).claim.body.code, 'proof_rejected')
    assert.equal((await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: 'a'.repeat(6500) })).status, 400)

    const concurrent = await claim(offer, client, {}, true)
    assert.deepEqual(concurrent.results.map(result => result.status).sort(), [200, 404])
    const accepted = concurrent.results.find(result => result.status === 200)
    assert.equal((await send(offer, 'pair', 'claim', concurrent.body)).status, 404)
    const whileOpen = await start(f.service, other)
    f.service.cancel(owner, offer.offer)
    assert.equal((await send(offer, 'pair', 'collection', { claim: accepted.body.claim })).status, 404)
    f.advance(6 * 60_000)
    assert.equal((await send(whileOpen, 'pair', 'challenge', { offer: whileOpen.offer, secret: whileOpen.secret })).status, 404)
    assert.deepEqual((await f.service.summary(owner)).devices, [])
    await f.restart()
    assert.deepEqual((await f.service.summary(other)).offers, [])
    const guessed = await start(f.service, other)
    // Keep the enrollment listener available for the valid-secret denial check.
    const disconnected = await start(f.service)
    for (let i = 0; i < 5; i++) assert.equal((await send(guessed, 'pair', 'challenge', { offer: guessed.offer, secret: token() })).status, 403)
    assert.equal((await send(guessed, 'pair', 'challenge', { offer: guessed.offer, secret: guessed.secret })).status, 404)
    f.disconnect()
    assert.equal((await send(disconnected, 'pair', 'challenge', { offer: disconnected.offer, secret: disconnected.secret })).body.code, 'interface_lost')
    assert.deepEqual((await f.service.summary(owner)).devices, [])
  } finally { await f.close() }
})

async function provision(service, offer, client) {
  const { claim: accepted } = await claim(offer, client)
  assert.equal(accepted.status, 200)
  const claimId = accepted.body.claim
  service.approve(owner, offer.offer, { code: accepted.body.code, claim: claimId })
  const nonce = (await send(offer, 'pair', 'collection', { claim: claimId })).body.nonce
  const proof = client.proof(offerFields(offer, 'collect', nonce, client, claimId))
  const certificate = await send(offer, 'pair', 'certificate', { claim: claimId, proof })
  assert.equal(certificate.status, 200)
  const { id, issuer, certificate: leaf } = certificate.body
  const credential = client.credential(leaf, issuer)
  const deadline = Date.parse(new crypto.X509Certificate(credential.cert).validTo)
  return { id, credential, deadline }
}

test('device identity is canonical across P-256 point encodings and earlier records retain their exclusivity', async () => {
  const f = await fixture()
  try {
    const client = await device()
    const publicKey = crypto.createPublicKey(client.privateKey)
    const standard = publicKey.export({ format: 'der', type: 'spki' })
    const compressedPoint = crypto.ECDH.convertKey(standard.subarray(-65), 'prime256v1', undefined, undefined, 'compressed')
    // Standard DER P-256 SPKI header for a 33-byte compressed test point.
    const compressed = Buffer.concat([Buffer.from('3039301306072a8648ce3d020106082a8648ce3d030107032200', 'hex'), compressedPoint])
    const alternate = crypto.createPublicKey({ key: compressed, format: 'der', type: 'spki' })
    assert.notDeepEqual(compressed, standard)
    assert.equal(canonicalDeviceKey(alternate).identity, canonicalDeviceKey(publicKey).identity)
    const store = pairingStore(f.db)
    const authority = await loadAuthorities(path.join(f.directory, 'pairing-identity'), f.now())
    const certificate = await clientCertificate(authority.client, publicKey, f.now())
    const details = { name: 'Previously paired device', account: owner, profile, expires: f.now() + 5000 }
    const earlier = store.reserve({ ...details, installation: client.installation,
      identity: fingerprint(compressed), publicDer: compressed.toString('base64url') }, certificate, f.now())
    assert.ok(earlier)
    const reissued = await clientCertificate(authority.client, publicKey, f.now())
    const canonical = canonicalDeviceKey(publicKey)
    assert.equal(store.reserve({ ...details, account: other, installation: crypto.randomUUID(),
      identity: canonical.identity, publicDer: standard.toString('base64url') }, reissued, f.now()), null)
    assert.equal(store.list(owner, f.now())[0].identity, fingerprint(compressed))
    assert.deepEqual(store.list(other, f.now()), [])
  } finally { await f.close() }
})

test('disabling pairing after restart invalidates an already issued provisional certificate', async () => {
  const f = await fixture()
  try {
    const offer = await start(f.service)
    const { id, credential } = await provision(f.service, offer, await device())
    await f.restart()
    assert.equal((await f.service.summary(owner)).devices[0].paired, null)
    await f.service.disable(owner)
    await f.service.enable(owner, { name: selected.name, ip: selected.ip })
    offer.device = (await f.service.summary(owner)).selected.port
    const denied = await send(offer, 'device', 'status', undefined, credential)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'revoked')
    assert.equal((await f.service.summary(owner)).devices.find(row => row.id === id).paired, null)
  } finally { await f.close() }
})

test('an in-flight enrollment request is refused when the selected interface disappears', async () => {
  const f = await fixture()
  try {
    const offer = await start(f.service)
    const entered = f.nextPresenceCheck()
    const response = await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret }, {
      beforeBodyCompletes: entered.then(() => f.disconnect()),
    })
    assert.equal(response.status, 403)
    assert.equal(response.body.code, 'interface_lost')
    assert.deepEqual((await f.service.summary(owner)).devices, [])
  } finally { await f.close() }
})

test('late validation cannot charge a pending approval for a stale enrollment request', { timeout: 15_000 }, async () => {
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const finish = new Promise(resolve => { release = resolve })
  const first = await device()
  const second = await device()
  const f = await fixture(async input => {
    const verified = await readCsr(input)
    if (input === first.csr) { entered(); await finish }
    return verified
  })
  try {
    const offer = await start(f.service)
    const input = await claimBody(offer, first)
    const stale = send(offer, 'pair', 'claim', { ...input, proof: second.proof(['different context']) })
    await ready
    const { claim: accepted } = await claim(offer, second)
    assert.equal(accepted.status, 200)
    release()
    assert.equal((await stale).body.code, 'offer_unavailable')
    f.service.approve(owner, offer.offer, { code: accepted.body.code, claim: accepted.body.claim })
    assert.equal((await f.service.summary(owner)).offers[0].state, 'approved')
  } finally { release(); await f.close() }
})

test('an authenticated connection loses access at the encoded certificate expiry', async () => {
  const f = await fixture()
  const keep = new https.Agent({ keepAlive: true })
  try {
    const offer = await start(f.service)
    const { credential, deadline } = await provision(f.service, offer, await device())
    const first = await send(offer, 'device', 'status', undefined, { ...credential, agent: keep })
    assert.equal(first.body.expires, deadline)
    f.advance(deadline - f.now())
    const expired = await send(offer, 'device', 'status', undefined, { ...credential, agent: keep })
    assert.equal(expired.socket, first.socket)
    assert.equal(expired.body.code, 'expired')
    assert.equal(expired.status, 403)
  } finally { keep.destroy(); await f.close() }
})

test('enrollment and authenticated connections use independent request budgets', async () => {
  const f = await fixture()
  try {
    const active = await start(f.service)
    const { credential } = await provision(f.service, active, await device())
    assert.equal((await send(active, 'device', 'status', undefined, credential)).status, 200)
    const offer = await start(f.service, other)
    let response
    for (let i = 0; i <= 61; i++) {
      response = await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret })
      if (response.status === 429) break
      assert.equal(response.status, 200)
    }
    assert.equal(response.status, 429)
    assert.equal((await send(active, 'device', 'status', undefined, credential)).status, 200)
  } finally { await f.close() }
})

test('laptop pairing boundaries accept only private IPv4 subnets and same-origin loopback requests', () => {
  assert.equal(privateIp('0.0.0.0'), false)
  assert.equal(privateIp('::'), false)
  assert.equal(privateIp('8.8.8.8'), false)
  assert.equal(privateIp('192.168.10.5'), true)
  assert.equal(sameSubnet('192.168.10.5', '192.168.10.23', 24), true)
  assert.equal(sameSubnet('192.168.10.5', '192.168.11.23', 24), false)
  const req = { method: 'POST', headers: { host: 'localhost:5173', origin: 'https://localhost:5173' },
    socket: { remoteAddress: '127.0.0.1' } }
  assert.equal(browserBoundary(req), true)
  assert.equal(browserBoundary({ ...req, socket: { remoteAddress: '192.168.10.23' } }), false)
  assert.equal(browserBoundary({ ...req, headers: { ...req.headers, origin: 'https://example.invalid' } }), false)
  assert.equal(browserBoundary({ ...req, headers: { ...req.headers, 'x-forwarded-host': 'example.invalid' } }), false)
  for (const [peer, host, scheme] of [
    ['127.0.0.1', '127.0.0.1:3001', 'http'],
    ['::1', '[::1]:5173', 'https'],
    ['::ffff:127.0.0.1', 'localhost:5173', 'https'],
  ]) {
    assert.equal(browserBoundary({ method: 'POST', socket: { remoteAddress: peer },
      headers: { host, origin: scheme + '://' + host, 'sec-fetch-site': 'same-origin' } }), true)
  }
  for (const headers of [
    { host: 'example.invalid', origin: 'https://example.invalid' },
    { origin: 'https://localhost:3001' }, { origin: 'null' }, { origin: 'https://localhost:5173/path' },
    { origin: 'https://localhost:5173.example.invalid' }, { origin: undefined },
    { forwarded: '' }, { forwarded: 'for=127.0.0.1' }, { 'x-forwarded-for': '127.0.0.1' },
    { 'sec-fetch-site': '' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal(browserBoundary({ ...req, headers: { ...req.headers, ...headers } }), false, JSON.stringify(headers))
  }
  for (const method of ['GET', 'HEAD']) {
    assert.equal(browserBoundary({ ...req, method, headers: { host: req.headers.host } }), true)
    assert.equal(browserBoundary({ ...req, method, headers: { ...req.headers, origin: 'null' } }), false)
  }
})

test('only the account that selected the interface can enable or disable it', async () => {
  const f = await fixture()
  try {
    const input = { name: selected.name, ip: selected.ip }
    for (const operation of [() => f.service.enable(other, input), () => f.service.disable(other)]) {
      await assert.rejects(operation, error => error.pairingCode === 'configuration_owned')
      assert.equal((await f.service.summary(owner)).state, 'available')
    }
  } finally { await f.close() }
})
