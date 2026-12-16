const https = require('node:https')
const { createHmac, createPublicKey, randomBytes, randomInt, randomUUID, X509Certificate } = require('node:crypto')
const path = require('node:path')
const express = require('express')
const QR = require('qrcode')
const { pairingStore } = require('./pairing-store.cjs')
const { network, browserBoundaryFailure } = require('./pairing-network.cjs')
const { loadAuthorities, serverCertificate, clientCertificate, fingerprint, token, decode,
  matchesSecret, readCsr, proofValid } = require('./pairing-certificates.cjs')
const { parseStrictJson } = require('./portable-archive.cjs')
const { MAX_FRAME: MAX_SYNC_BODY } = require('./sync-protocol.cjs')

const OFFER_LIFE = 5 * 60_000
const NONCE_LIFE = 35_000
const RENEW_WINDOW = 2 * 86_400_000
const DEVICE_PORT = 34443
const MAX_OFFERS = 8
const MAX_BODY = 6144
const SYNC_ROUTES = new Map([
  ['/sync/v1/status', 'status'], ['/sync/v1/push', 'push'], ['/sync/v1/pull', 'pull'], ['/sync/v1/ack', 'ack'],
  ...['requested', 'review-start', 'review-add', 'review-preview', 'review-confirm', 'conflicts', 'conflict-ack']
    .map(action => ['/sync/v1/' + action, action]),
])
const TLS_OPTIONS = {
  minVersion: 'TLSv1.2',
  ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:TLS_AES_128_GCM_SHA256:TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256',
  secureOptions: require('node:crypto').constants.SSL_OP_NO_TICKET,
}
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
const allowedName = value => typeof value === 'string' && value === value.trim() && value.length >= 1 &&
  value.length <= 64 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value)
const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))

function fail(status, code = 'invalid_request', error = 'The pairing request was not accepted.') {
  throw Object.assign(new Error(error), { pairingStatus: status, pairingCode: code })
}

function jsonReply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' })
  res.end(JSON.stringify(value))
}

async function body(req, keys, max = MAX_BODY) {
  const length = req.headers['content-length']
  if (req.headers['content-type'] !== 'application/json' || req.headers['content-encoding'] ||
      req.headers['transfer-encoding'] || !/^[1-9]\d{0,5}$/.test(length || '')) {
    fail(400)
  }
  if (Number(length) > max) fail(keys ? 400 : 413, keys ? 'invalid_request' : 'frame_too_large')
  const chunks = []
  let received = 0
  for await (const chunk of req) {
    received += chunk.length
    if (received > max) fail(413, 'frame_too_large')
    chunks.push(chunk)
  }
  let value
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    value = keys ? JSON.parse(text) : parseStrictJson(text)
  } catch { fail(400) }
  if (received !== Number(length) || (keys && !exact(value, keys))) fail(400)
  return value
}

function limited() {
  const records = new Map()
  return (address, now) => {
    const limit = address === '' ? 900 : 60
    if (records.size > 256) for (const [key, row] of records) if (row.until <= now) records.delete(key)
    const old = records.get(address)
    if (!old && records.size >= 512) return false
    const row = old && old.until > now ? old : { until: now + 60_000, count: 0 }
    row.count++
    records.set(address, row)
    return row.count <= limit
  }
}

function pairingService({ db, dataDir, clock = Date.now, adapter = network, devicePort = DEVICE_PORT, verifyCsr = readCsr, observeDeviceTls, sync }) {
  const store = pairingStore(db)
  const offers = new Map()
  // Reconstruct an open offer for its owner without persisting its bearer code.
  const displayKey = randomBytes(32)
  const offerSecret = id => createHmac('sha256', displayKey).update(id).digest('base64url')
  const rates = { enrollment: limited(), device: limited() }
  const syncRate = limited()
  let config = store.configuration()
  let enabled = null
  let selectedAtRequest = false
  let inFlight = false
  let closed = false

  const toPublic = item => ({
    id: item.id, claim: item.claim, created: item.created, expires: item.expires,
    state: item.state, deviceName: item.name, identity: item.identity, profile: item.profile, requestedAt: item.requestedAt,
  })

  function retireOffer(item) {
    if (item.device) disconnect(store.cancelPending(item.account, item.device, clock()) || [])
    offers.delete(item.id)
  }

  function sweep() {
    const now = clock()
    for (const item of offers.values()) if (item.expires <= now) retireOffer(item)
    if (offers.size === 0 && enabled?.enrollment) {
      const stillEnabled = enabled
      closeListener(stillEnabled.enrollment)
      stillEnabled.enrollment = null
    }
  }

  async function listen(current, role, options, port) {
    const sockets = new Map()
    const server = https.createServer({
      ...TLS_OPTIONS, ...options,
      handshakeTimeout: 8000, headersTimeout: 8000, requestTimeout: 10_000, connectionsCheckingInterval: 1000,
      keepAliveTimeout: 8000, maxHeaderSize: 4096, sessionTimeout: 10,
    }, (req, res) => {
      // Request bodies and URLs are never logged. A deadline also bounds stalled body reads.
      req.setTimeout(8000, () => req.destroy())
      handle(current, role, req).then(result => jsonReply(res, 200, result), error => {
        if (!res.destroyed) jsonReply(res, error.pairingStatus || 400, {
          code: error.pairingCode || 'invalid_request',
          error: error.pairingStatus ? error.message : 'The pairing request was not accepted.',
        })
      })
    })
    if (role === 'device') observeDeviceTls?.(server)
    server.maxConnections = 48
    server.maxRequestsPerSocket = 50
    server.on('connection', socket => {
      sockets.set(socket, null)
      socket.once('close', () => sockets.delete(socket))
      // The TLS request handler independently checks the current link and source.
      if (!adapter.permits(current.selected, socket.remoteAddress)) socket.destroy()
    })
    server.on('secureConnection', socket => {
      const peer = socket.getPeerCertificate()
      if (peer?.raw) {
        sockets.set(socket, fingerprint(peer.raw))
        socket.once('close', () => sockets.delete(socket))
      }
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host: current.selected.ip, port, exclusive: true }, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    server.on('error', () => { if (enabled === current) stopNetwork(true) })
    return { server, sockets, port: server.address().port }
  }

  function closeListener(listener) {
    if (!listener) return
    listener.server.close()
    for (const socket of listener.sockets.keys()) socket.destroy()
    listener.server.closeAllConnections()
  }

  function disconnect(fingerprints) {
    const matches = new Set(fingerprints)
    if (!enabled?.device) return
    for (const [socket, identity] of enabled.device.sockets) if (matches.has(identity)) socket.destroy()
  }

  function stopNetwork(cancelPending = false) {
    if (cancelPending) store.cancelUnpaired(clock())
    const previous = enabled
    enabled = null
    closeListener(previous?.device)
    closeListener(previous?.enrollment)
    // Already-issued provisional certificates expire when the original offer expires.
    offers.clear()
  }

  async function activate(selected) {
    const authority = await loadAuthorities(path.join(dataDir, 'pairing-identity'), clock())
    const tls = await serverCertificate(authority.server, selected.ip, clock())
    if (closed || !adapter.present(selected)) fail(409, 'interface_lost', 'The selected Wi-Fi address is unavailable.')
    const next = {
      selected, authority, tls, enrollment: null,
      fingerprint: fingerprint(authority.server.cert.raw),
      leafExpires: Date.parse(new X509Certificate(tls.cert).validTo),
    }
    next.device = await listen(next, 'device', {
      ...tls, ca: authority.client.pem, requestCert: true, rejectUnauthorized: true,
    }, selected.port)
    if (closed || !adapter.present(selected)) {
      closeListener(next.device)
      fail(409, 'interface_lost', 'The selected Wi-Fi address is unavailable.')
    }
    enabled = next
  }

  async function locked(callback) {
    if (inFlight || closed) fail(409, 'busy', 'Pairing is busy. Try again.')
    inFlight = true
    try { return await callback() } finally { inFlight = false }
  }

  const checkNetwork = setInterval(() => {
    sweep()
    if (!enabled || selectedAtRequest) return
    const current = enabled
    selectedAtRequest = true
    const same = row => row.name === current.selected.name && row.ip === current.selected.ip && row.prefix === current.selected.prefix
    adapter.list().then(rows => {
      if (enabled !== current) return
      if (!rows.some(same)) {
        stopNetwork(true)
        return
      }
      if (clock() <= current.leafExpires - 86_400_000) return
      return serverCertificate(current.authority.server, current.selected.ip, clock()).then(tls => {
        if (enabled !== current) return
        current.device.server.setSecureContext({ ...TLS_OPTIONS, ...tls, ca: current.authority.client.pem })
        current.enrollment?.server.setSecureContext({ ...TLS_OPTIONS, ...tls })
        current.tls = tls
        current.leafExpires = Date.parse(new X509Certificate(tls.cert).validTo)
      })
    }).catch(() => { if (enabled === current) stopNetwork(true) }).finally(() => { selectedAtRequest = false })
  }, 6000).unref()

  if (config) locked(async () => {
    const rows = await adapter.list()
    if (rows.some(row => row.name === config.name && row.ip === config.ip && row.prefix === config.prefix)) await activate(config)
  }).catch(() => {}) // The browser reports a saved address with no active listener.

  function getOffer(id) {
    const item = offers.get(id)
    if (!item || item.expires <= clock()) fail(404, 'offer_unavailable')
    return item
  }

  function getClaim(id) {
    if (!uuid(id)) fail(400)
    for (const item of offers.values()) if (item.claim === id && item.expires > clock()) return item
    fail(404, 'offer_unavailable')
  }

  async function display(account, id) {
    const item = getOffer(id)
    const current = enabled
    function checkOpen() {
      if (getOffer(id) !== item || item.account !== account || item.state !== 'open' ||
          !current?.enrollment || enabled !== current || !adapter.present(current.selected)) fail(404, 'offer_unavailable')
    }
    checkOpen()
    const payload = {
      v: 1, ip: current.selected.ip, pair: current.enrollment.port, device: current.device.port,
      offer: id, secret: offerSecret(id), expires: item.expires, ca: current.authority.server.cert.raw.toString('base64url'),
      fingerprint: current.fingerprint,
    }
    const manual = 'habitline-pair:v1:' + Buffer.from(JSON.stringify(payload)).toString('base64url')
    const qr = await QR.toDataURL(manual, { errorCorrectionLevel: 'M', margin: 4, width: 480 }).catch(() => null)
    checkOpen()
    return { offer: toPublic(item), manual, qr, address: payload.ip, port: payload.pair, fingerprint: payload.fingerprint }
  }

  function checkSecret(item, secret) {
    if (item.state !== 'open' || item.attempts >= 5 || !item.secretHash) fail(404, 'offer_unavailable')
    if (!matchesSecret(secret, item.secretHash)) {
      item.attempts++
      if (item.attempts === 5) retireOffer(item)
      fail(403, 'secret_rejected')
    }
  }

  const fields = (purpose, current, item, nonce, installation = item.installation,
    profile = item.profile, digest = item.csrDigest) =>
    ['habitline-pairing-v1', purpose, current.fingerprint, item.id, nonce, installation, profile, digest,
      ...(purpose === 'collect' ? [item.claim] : [])]

  function assertNetwork(current, req) {
    if (closed || enabled !== current || !adapter.present(current.selected) ||
        !adapter.permits(current.selected, req.socket.remoteAddress)) fail(403, 'interface_lost')
  }

  async function readLanBody(current, req, keys) {
    const input = await body(req, keys)
    assertNetwork(current, req)
    return input
  }

  async function enroll(current, req) {
    const action = req.url
    if (action === '/v1/pair/challenge') {
      const input = await readLanBody(current, req, ['offer','secret'])
      if (!uuid(input.offer)) fail(400)
      const item = getOffer(input.offer)
      checkSecret(item, input.secret)
      if (!item.challenge || item.challengeUntil <= clock()) {
        item.challenge = token()
        item.challengeUntil = clock() + NONCE_LIFE
      }
      return { nonce: item.challenge }
    }
    if (action === '/v1/pair/claim') {
      const input = await readLanBody(current, req, ['offer','secret','installation','profile','name','csr','proof'])
      if (!uuid(input.offer) || !uuid(input.installation) || !uuid(input.profile) || !allowedName(input.name)) fail(400)
      const item = getOffer(input.offer)
      checkSecret(item, input.secret)
      const challenge = item.challenge
      const until = item.challengeUntil
      if (!challenge || until <= clock()) fail(409, 'challenge_expired')
      const assertOpenChallenge = () => {
        assertNetwork(current, req)
        if (getOffer(input.offer) !== item || item.state !== 'open') fail(404, 'offer_unavailable')
        if (item.challenge !== challenge || until <= clock()) fail(409, 'challenge_expired')
      }
      let request
      try { request = await verifyCsr(input.csr) } catch {
        assertOpenChallenge()
        item.attempts++
        if (item.attempts >= 5) retireOffer(item)
        fail(400, 'csr_rejected')
      }
      assertOpenChallenge()
      if (!proofValid(input.proof, request.publicKey, fields('claim', current, item, challenge, input.installation, input.profile, request.digest))) {
        item.attempts++
        if (item.attempts >= 5) retireOffer(item)
        fail(403, 'proof_rejected')
      }
      Object.assign(item, {
        state: 'awaiting', secretHash: null, challenge: null,
        claim: randomUUID(), comparison: String(randomInt(1_000_000)).padStart(6, '0'),
        csrDigest: request.digest, identity: request.identity, publicKey: request.publicKey,
        publicDer: request.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        installation: input.installation, profile: input.profile, name: input.name, requestedAt: clock(),
      })
      return { claim: item.claim, code: item.comparison, identity: item.identity }
    }
    if (action === '/v1/pair/collection') {
      const input = await readLanBody(current, req, ['claim'])
      const item = getClaim(input.claim)
      if (item.state === 'awaiting') return { state: 'awaiting' }
      if (!item.collection || item.collectionUntil <= clock()) {
        item.collection = token()
        item.collectionUntil = clock() + NONCE_LIFE
      }
      return { state: 'approved', nonce: item.collection }
    }
    if (action === '/v1/pair/certificate') {
      const input = await readLanBody(current, req, ['claim','proof'])
      const item = getClaim(input.claim)
      const nonce = item.collection
      if (item.state !== 'approved' || !nonce || item.collectionUntil <= clock() || item.issuing) fail(409, 'collection_unavailable')
      if (!proofValid(input.proof, item.publicKey, fields('collect', current, item, nonce))) {
        item.attempts++
        if (item.attempts >= 5) retireOffer(item)
        fail(403, 'proof_rejected')
      }
      item.collection = null
      item.issuing = true
      try {
        let certificate = item.device && store.pendingCertificate(item.device, clock())
        if (item.device && !certificate) fail(409, 'collection_unavailable')
        if (!certificate) {
          certificate = await clientCertificate(current.authority.client, item.publicKey, clock())
          assertNetwork(current, req)
          if (getClaim(input.claim) !== item || item.state !== 'approved') fail(409, 'collection_unavailable')
          item.device = store.reserve(item, certificate, clock())
          if (!item.device) fail(409, 'already_registered', 'This installation or device key already has a live registration.')
        }
        return { id: item.device, certificate: certificate.certificate, issuer: current.authority.client.cert.raw.toString('base64url') }
      } finally { item.issuing = false }
    }
    fail(404)
  }

  function assertPeerValidity(peer, now) {
    if (!(now >= Date.parse(peer.validFrom) && now < Date.parse(peer.validTo))) fail(403, 'expired')
  }

  async function authenticated(current, req) {
    const peer = req.socket.getPeerX509Certificate()
    if (!req.socket.authorized || !peer?.raw) fail(403, 'unregistered')
    assertPeerValidity(peer, clock())
    const identity = fingerprint(peer.raw)
    const syncAction = SYNC_ROUTES.get(req.url)
    if (sync && typeof sync[syncAction] === 'function' && req.method === 'POST') {
      const before = store.forRenewal(identity, clock())
      if (!before || before.account !== config?.account) fail(403, 'credential_unavailable')
      if (!syncRate(before.id, clock())) fail(429, 'rate_limited')
      const input = await body(req, null, MAX_SYNC_BODY)
      assertNetwork(current, req)
      const now = clock()
      assertPeerValidity(peer, now)
      const registration = store.forRenewal(identity, now)
      if (!registration || registration.account !== config?.account) fail(403, 'credential_unavailable')
      try {
        return sync[syncAction]({ account: registration.account, device: registration.id,
          profile: registration.profile, installation: registration.installation }, input)
      } catch (error) {
        if ([400, 403, 409, 413].includes(error.status) && /^[a-z_]{1,48}$/.test(error.code || '')) {
          fail(error.status, error.code, 'The synchronization request was rejected.')
        }
        fail(500, 'sync_error', 'Synchronization could not be committed.')
      }
    }
    if (req.url === '/v1/device/status' && req.method === 'GET' &&
        !req.headers['content-length'] && !req.headers['transfer-encoding']) {
      const result = store.status(identity, clock())
      if (!result.device) fail(403, result.code)
      if (result.row.paired === null) {
        for (const item of offers.values()) if (item.device === result.row.id) offers.delete(item.id)
      }
      return result.device
    }
    if (req.url === '/v1/device/renew' && req.method === 'POST') {
      await readLanBody(current, req, [])
      const now = clock()
      assertPeerValidity(peer, now)
      const currentDevice = store.forRenewal(identity, now)
      if (!currentDevice) fail(403, 'credential_unavailable')
      if (currentDevice.expires - now > RENEW_WINDOW) fail(409, 'renewal_not_due')
      let certificate = store.pendingCertificate(currentDevice.id, now)
      if (!certificate) {
        const key = createPublicKey({ key: decode(currentDevice.public_key, 160), type: 'spki', format: 'der' })
        certificate = await clientCertificate(current.authority.client, key, now)
      }
      assertNetwork(current, req)
      const authorizedAt = clock()
      assertPeerValidity(peer, authorizedAt)
      const issued = store.renew(identity, certificate, authorizedAt, RENEW_WINDOW)
      if (!issued) fail(403, 'credential_unavailable')
      return { id: currentDevice.id, certificate: issued.certificate, issuer: current.authority.client.cert.raw.toString('base64url') }
    }
    fail(404)
  }

  async function handle(current, role, req) {
    assertNetwork(current, req)
    const localPort = role === 'device' ? current.device.port : current.enrollment?.port
    if (req.headers.host !== current.selected.ip + ':' + localPort ||
        req.headers.origin || req.headers.cookie || req.headers.authorization ||
        req.headers.forwarded || Object.keys(req.headers).some(name => name.startsWith('x-forwarded-'))) fail(403)
    const now = clock()
    const rate = rates[role]
    if (!rate('', now) || !rate(req.socket.remoteAddress, now)) fail(429, 'rate_limited')
    if (role === 'enrollment' && req.method === 'POST') return enroll(current, req)
    if (role === 'device') return authenticated(current, req)
    fail(404)
  }

  return {
    async summary(account) {
      sweep()
      let interfaces
      try { interfaces = await adapter.list() } catch { interfaces = [] }
      return {
        state: enabled && adapter.present(enabled.selected) ? 'available' : config ? 'interface_unavailable' : 'disabled',
        selected: config && { name: config.name, ip: config.ip, port: config.port, editable: config.account === account },
        fingerprint: enabled?.fingerprint ?? null,
        interfaces, offers: [...offers.values()].filter(row => row.account === account).map(toPublic),
        devices: store.list(account, clock()),
      }
    },
    enable(account, input) {
      return locked(async () => {
        if (!exact(input, ['name','ip']) || typeof input.name !== 'string' || input.name.length > 128 ||
            typeof input.ip !== 'string' || input.ip.length > 15) fail(400)
        if (config && config.account !== account) fail(403, 'configuration_owned')
        const selected = (await adapter.list()).find(row => row.name === input.name && row.ip === input.ip)
        if (!selected) fail(400, 'interface_unavailable', 'Select an available private Wi-Fi interface.')
        const prior = store.configuration()
        const port = prior?.port ?? devicePort
        if (enabled && enabled.selected.name === selected.name && enabled.selected.ip === selected.ip &&
            enabled.selected.prefix === selected.prefix) return { ready: true }
        stopNetwork(true)
        try {
          await activate({ ...selected, port })
          if (!store.setConfiguration(account, { ...selected, port: enabled.device.port })) fail(403, 'configuration_owned')
          config = store.configuration()
        } catch (error) {
          stopNetwork()
          if (error.pairingStatus) throw error
          fail(409, 'listener_unavailable', 'The local pairing listener could not start. Check Wi-Fi, the port, and the pairing identity directory.')
        }
        return { ready: true }
      })
    },
    disable(account) {
      return locked(async () => {
        if (config && config.account !== account) fail(403, 'configuration_owned')
        stopNetwork(true)
        if (!store.setConfiguration(account, null)) fail(403, 'configuration_owned')
        config = null
      })
    },
    start(account) {
      return locked(async () => {
        sweep()
        const current = enabled
        if (!current || !adapter.present(current.selected)) fail(409, 'interface_lost', 'Enable a Wi-Fi interface first.')
        if (offers.size >= MAX_OFFERS || [...offers.values()].some(item => item.account === account)) fail(409, 'offer_exists', 'Cancel or finish the current pairing before starting again.')
        if (!current.enrollment) current.enrollment = await listen(current, 'enrollment', {
          ...current.tls, requestCert: false,
        }, 0)
        if (enabled !== current) {
          closeListener(current.enrollment)
          fail(409, 'interface_lost')
        }
        const now = clock()
        const id = randomUUID()
        const secret = offerSecret(id)
        const item = { id, account, created: now, expires: now + OFFER_LIFE, state: 'open',
          secretHash: fingerprint(decode(secret, 32)), attempts: 0 }
        offers.set(item.id, item)
        try {
          return await display(account, id)
        } catch (error) {
          retireOffer(item)
          sweep()
          throw error
        }
      })
    },
    display,
    approve(account, id, input) {
      if (!uuid(id) || !exact(input, ['code','claim']) || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) fail(400)
      const item = getOffer(id)
      if (item.account !== account) fail(404)
      if (item.state !== 'awaiting' || item.claim !== input.claim) fail(409, 'approval_mismatch')
      if (item.comparison !== input.code) {
        item.attempts++
        if (item.attempts >= 5) retireOffer(item)
        fail(409, 'approval_mismatch', 'Verify the comparison code and pending device.')
      }
      item.state = 'approved'
    },
    cancel(account, id) {
      if (!uuid(id)) fail(400)
      const item = getOffer(id)
      if (item.account !== account) fail(404)
      retireOffer(item)
      sweep()
    },
    revoke(account, id) {
      if (!uuid(id)) fail(400)
      const fingerprints = store.revoke(account, id, clock())
      if (!fingerprints) fail(404)
      disconnect(fingerprints)
      for (const item of offers.values()) if (item.device === id) offers.delete(item.id)
      sweep()
    },
    close() { closed = true; clearInterval(checkNetwork); stopNetwork() },
  }
}

function installPairing(app, db, dataDir, requireUser, sync) {
  const service = pairingService({ db, dataDir, sync })
  const router = express.Router()
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const reason = browserBoundaryFailure(req)
    if (reason) return res.status(403).json({ error: 'Open Habitline on this laptop to manage pairing.', reason })
    next()
  }, requireUser)
  router.use(express.json({ limit: '2kb', inflate: false }))
  const noBody = req => {
    if (req.headers['transfer-encoding'] || (Number(req.headers['content-length']) > 0 && !exact(req.body, []))) fail(400)
  }
  router.get('/', async (req, res) => res.json(await service.summary(req.userId)))
  router.post('/interface', async (req, res) => res.json(await service.enable(req.userId, req.body)))
  router.delete('/interface', async (req, res) => { noBody(req); await service.disable(req.userId); res.sendStatus(204) })
  router.post('/offers', async (req, res) => { noBody(req); res.status(201).json(await service.start(req.userId)) })
  router.post('/offers/:id/display', async (req, res) => { noBody(req); res.json(await service.display(req.userId, req.params.id)) })
  router.post('/offers/:id/approve', (req, res) => { service.approve(req.userId, req.params.id, req.body); res.sendStatus(204) })
  router.delete('/offers/:id', (req, res) => { noBody(req); service.cancel(req.userId, req.params.id); res.sendStatus(204) })
  router.delete('/devices/:id', (req, res) => { noBody(req); service.revoke(req.userId, req.params.id); res.sendStatus(204) })
  router.use((req, res) => res.status(404).json({ error: 'Pairing route not found.' }))
  router.use((error, req, res, next) => {
    res.status(error.pairingStatus || error.status || 500).json({
      error: error.pairingStatus ? error.message : 'The local pairing request could not be completed.',
    })
  })
  app.use('/api/pairing', router)
  return service
}

module.exports = { installPairing, pairingService }
