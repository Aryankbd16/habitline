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
const { fingerprint, token, JWS_HEADER, loadAuthorities, clientCertificate } = require('../server/pairing-certificates.cjs')

const DAY = 86_400_000
const profile = crypto.randomUUID()
const owner = 'owner-fixture'
const other = 'other-fixture'
const selected = { name: 'Isolated fixture', ip: '127.0.0.1', prefix: 24 }
const offerFields = (offer, purpose, nonce, device, claim) =>
  ['habitline-pairing-v1', purpose, offer.fingerprint, offer.offer, nonce, device.installation, profile, device.digest,
    ...(claim ? [claim] : [])]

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

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'habitline-f2-tls-'))
  const db = new Database(path.join(directory, 'fixture.db'))
  db.pragma('foreign_keys=ON')
  db.exec('CREATE TABLE users(id TEXT PRIMARY KEY)')
  db.prepare('INSERT INTO users VALUES (?)').run(owner)
  db.prepare('INSERT INTO users VALUES (?)').run(other)
  let present = true
  let now = Date.now() - 6 * DAY
  const adapter = {
    async list() { return present ? [selected] : [] },
    present: () => present,
    permits: (_, remote) => remote === '127.0.0.1',
  }
  const init = () => pairingService({ db, dataDir: directory, adapter, devicePort: 0, clock: () => now })
  let service = init()
  await service.enable(owner, { name: selected.name, ip: selected.ip })
  return {
    db, directory, get service() { return service }, advance(ms) { now += ms }, now: () => now,
    disconnect() { present = false },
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
  const { ca, ...options } = settings
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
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
    request.end(payload)
  })
}

async function start(service, account = owner) {
  const { manual } = await service.start(account)
  assert.match(manual, /^habitline-pair:v1:/)
  return JSON.parse(Buffer.from(manual.split(':').at(-1), 'base64url'))
}

async function claim(offer, client, override = {}, repeat = false) {
  const challenge = await send(offer, 'pair', 'challenge', { offer: offer.offer, secret: offer.secret })
  assert.equal(challenge.status, 200)
  const body = { offer: offer.offer, secret: offer.secret, installation: client.installation, profile, name: 'Test Android',
    csr: client.csr, proof: client.proof(offerFields(offer, 'claim', challenge.body.nonce, client)), ...override }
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
    const auth = client.credential(issued.certificate, issued.issuer)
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
})
