const fs = require('node:fs/promises')
const https = require('node:https')
const path = require('node:path')
const Database = require('better-sqlite3')
const { pairingService } = require('../../server/pairing.cjs')
const { loadAuthorities, serverCertificate, fingerprint } = require('../../server/pairing-certificates.cjs')

const DAY = 86_400_000
const local = { name: 'Disposable emulator bridge', ip: '127.0.0.1', prefix: 24 }
const account = 'emulator-fixture'
const legacyAccount = 'emulator-legacy'

function observeDeviceTls(server) {
  const report = (stage, socket, error) => {
    const peer = socket.getPeerCertificate?.()
    console.log(JSON.stringify({ stage, protocol: socket.getProtocol?.(), cipher: socket.getCipher?.()?.name,
      sharedSignatureAlgorithms: socket.getSharedSigalgs?.(), authorized: socket.authorized,
      peerCertificateAvailable: Boolean(peer?.raw), code: error?.code }))
  }
  server.on('tlsClientError', (error, socket) => report('before-secure-connection', socket, error))
  server.on('secureConnection', socket => report('secure-connection', socket))
}

async function main(directory) {
  const db = new Database(path.join(directory, 'emulator-pairing.db'))
  db.pragma('foreign_keys=ON')
  db.exec('CREATE TABLE users(id TEXT PRIMARY KEY)')
  for (const user of [account, legacyAccount]) db.prepare('INSERT INTO users VALUES (?)').run(user)
  let now = Date.now() - 6 * DAY
  const newService = () => pairingService({
    db, dataDir: directory, clock: () => now, devicePort: 0, observeDeviceTls,
    adapter: {
      list: async () => [local], present: () => true,
      permits: (_, remote) => remote === '127.0.0.1',
    },
  })
  const selection = { name: local.name, ip: local.ip }
  let service = newService()
  await service.enable(account, selection)
  const { manual, offer } = await service.start(account)
  const decodeOffer = value => JSON.parse(Buffer.from(value.split(':').at(-1), 'base64url'))
  const payload = decodeOffer(manual)
  const legacy = await service.start(legacyAccount)
  const legacyPayload = decodeOffer(legacy.manual)
  const authority = await loadAuthorities(path.join(directory, 'pairing-identity'), now)
  const tls = await serverCertificate(authority.server, local.ip, now)
  const wrongSan = await serverCertificate(authority.server, '127.0.0.2', now)
  // This controller exists only in CI on a loopback fixture database.
  // It drives the real administrator methods after the test device supplies its comparison code.
  const control = https.createServer({ ...tls, minVersion: 'TLSv1.2' }, async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/offer') return reply(200, payload)
      if (req.method === 'GET' && req.url === '/legacy-offer') return reply(200, legacyPayload)
      if (req.method !== 'POST') return reply(404, {})
      const parts = []
      let received = 0
      for await (const chunk of req) {
        received += chunk.length
        if (received > 1024) return reply(400, {})
        parts.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(parts))
      if (req.url === '/approve') service.approve(account, offer.id, body)
      else if (req.url === '/legacy-approve') service.approve(legacyAccount, legacy.offer.id, body)
      else if (req.url === '/legacy-cancel') service.cancel(legacyAccount, legacy.offer.id)
      else if (req.url === '/foreign-revoke') service.revoke(legacyAccount, body.id)
      else if (req.url === '/revoke') service.revoke(account, body.id)
      else if (req.url === '/restart') {
        service.close()
        service = newService()
        try { await service.enable(account, selection) } catch (error) {
          if (error.pairingCode !== 'busy') throw error
        }
        const deadline = Date.now() + 4000
        while ((await service.summary(account)).state !== 'available') {
          if (Date.now() >= deadline) throw new Error('Fixture listener did not restart')
          await new Promise(resolve => setTimeout(resolve, 25))
        }
      }
      else if (req.url === '/advance') now += 5.5 * DAY
      else if (req.url === '/wrong-san') control.setSecureContext({ ...wrongSan, minVersion: 'TLSv1.2' })
      else return reply(404, {})
      reply(200, {})
    } catch { reply(409, {}) }
  })
  control.requestTimeout = 8000
  control.headersTimeout = 8000
  await new Promise((resolve, reject) => {
    control.once('error', reject)
    control.listen(0, local.ip, resolve)
  })
  const ready = {
    control: control.address().port, pairing: payload.pair, device: payload.device,
    anchor: authority.server.cert.raw.toString('base64url'), fingerprint: fingerprint(authority.server.cert.raw),
  }
  await fs.writeFile(path.join(directory, 'ready.tmp'), JSON.stringify(ready), { mode: 0o600 })
  await fs.rename(path.join(directory, 'ready.tmp'), path.join(directory, 'ready.json'))
  process.once('SIGTERM', () => {
    service.close()
    control.closeAllConnections()
    control.close(() => { db.close() })
  })
}
main(process.argv[2]).catch(() => {
  console.error('Pairing TLS fixture could not start')
  process.exitCode = 1
})
