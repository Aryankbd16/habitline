const fs = require('node:fs/promises')
const https = require('node:https')
const path = require('node:path')
const Database = require('better-sqlite3')
const { pairingService } = require('../../server/pairing.cjs')
const { loadAuthorities, serverCertificate, fingerprint } = require('../../server/pairing-certificates.cjs')
const { pairingStore } = require('../../server/pairing-store.cjs')
const { migratePortableBackup } = require('../../server/portable-migration.cjs')
const { portableBackup } = require('../../server/portable-backup.cjs')
const { syncDomain } = require('../../server/sync-domain.cjs')
const { syncStore } = require('../../server/sync-store.cjs')
const { syncReconciliation } = require('../../server/sync-reconciliation.cjs')
const { captureTrackerWrite } = require('../../server/sync-capture.cjs')
const { HOST_LOOPBACK, EMULATOR_HOST_ALIAS, bridgeEmulatorPorts, verifyEnrollmentRelay } = require('./pairing-relay.cjs')

const DAY = 86_400_000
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

async function main(directory, releaseUpgrade) {
  const local = { name: 'Disposable emulator bridge', ip: releaseUpgrade ? EMULATOR_HOST_ALIAS : HOST_LOOPBACK, prefix: 24 }
  const db = new Database(path.join(directory, 'emulator-pairing.db'))
  db.pragma('foreign_keys=ON')
  db.exec(await fs.readFile(path.join(__dirname, '../../tests/fixtures/laptop-stage-e.sql'), 'utf8'))
  const fixtureTime = '2026-01-01T00:00:00.000Z'
  for (const user of [account, legacyAccount]) {
    db.prepare("INSERT INTO users VALUES (?,?,?,'unused',NULL,'{}',?)").run(user,user,user + '@example.invalid',fixtureTime)
  }
  migratePortableBackup(db)
  pairingStore(db)
  const backup = portableBackup(db)
  const store = syncStore(db, { apply: syncDomain(db, backup) })
  const review = syncReconciliation(db, store, backup)
  let now = Date.now() - 6 * DAY
  const clock = releaseUpgrade ? Date.now : () => now
  let failNextPush = false
  let failNextPull = false
  const handlers = { ...store, ...review,
    push(identity, input) {
      const result = store.push(identity, input)
      if (failNextPush) { failNextPush = false; throw new Error('Fixture lost the committed response') }
      return result
    },
    pull(identity, input) {
      if (failNextPull) { failNextPull = false; throw new Error('Fixture interrupted the download') }
      return store.pull(identity, input)
    },
  }
  // The Android scale cohorts make hundreds of authenticated requests while the
  // certificate clock is simulated. Let the real rate limiter roll its window.
  const sync = Object.fromEntries(Object.entries(handlers).map(([action, handler]) => [action, (...args) => {
    now += 2000
    return handler(...args)
  }]))
  const newService = () => pairingService({
    db, dataDir: directory, clock, devicePort: 0, observeDeviceTls, sync,
    adapter: {
      list: async () => [local], present: () => true,
      permits: (_, remote) => remote === HOST_LOOPBACK,
    },
  })
  const selection = { name: local.name, ip: local.ip }
  let service = newService()
  await service.enable(account, selection)
  let scale
  const createScaleHabit = db.prepare(`INSERT INTO habits (id,user_id,name,description,category,icon,type,frequency,start_date,
    points,priority,reminder_time,is_archived,created_at,schedule_history,xp_value)
    VALUES(?,?,?,'','General','⭐','binary','{"type":"daily"}','2026-01-01',1,'medium',NULL,0,?,'[]',10)`)
  const { manual, offer } = await service.start(account)
  const decodeOffer = value => JSON.parse(Buffer.from(value.split(':').at(-1), 'base64url'))
  const payload = decodeOffer(manual)
  const legacy = await service.start(legacyAccount)
  const legacyPayload = decodeOffer(legacy.manual)
  const closeRelays = releaseUpgrade ? await bridgeEmulatorPorts([payload.pair, payload.device]) : null
  const authority = await loadAuthorities(path.join(directory, 'pairing-identity'), clock())
  if (releaseUpgrade) {
    // pairingService issues the enrollment certificate for local.ip. Check
    // the actual leaf through the relay before advertising fixture readiness.
    if (payload.ip !== local.ip) throw new Error('Pairing offer IP differs from the fixture listener')
    await verifyEnrollmentRelay(payload.pair, payload.ip, authority.server.pem).catch(error => {
      throw new Error('Pairing enrollment TLS did not verify for the advertised IP', { cause: error })
    })
  }
  const controlTls = await serverCertificate(authority.server, HOST_LOOPBACK, clock())
  const wrongSan = await serverCertificate(authority.server, '127.0.0.2', now)
  // This controller exists only in CI on a loopback fixture database.
  // It drives the real administrator methods after the test device supplies its comparison code.
  const control = https.createServer({ ...controlTls, minVersion: 'TLSv1.2' }, async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && req.url === '/offer') return reply(200, payload)
      if (releaseUpgrade && req.method === 'GET' && req.url === '/upgrade-pairing') {
        const { devices, offers } = await service.summary(account)
        const currentCertificate = db.prepare("SELECT fingerprint FROM pairing_certificates WHERE device=? AND state='current'")
        return reply(200, {
          pending: offers.find(item => item.id === offer.id && item.state === 'awaiting')?.claim ?? null,
          devices: devices.map(device => ({
            ...device, certificateFingerprint: currentCertificate.get(device.id)?.fingerprint ?? null,
          })),
        })
      }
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
      else if (req.url === '/scale-start') {
        const size = Number(body.size)
        if (![100,1000,10000].includes(size)) return reply(400,{})
        db.transaction(() => {
          // Each cohort starts with a fresh tracker and sync relationship in the disposable fixture.
          // Keep the enrolled identity so the production listener still authenticates the same account.
          for (const table of ['sync_review','sync_resolutions','sync_conflicts','sync_receipts','sync_heads',
            'sync_stream','sync_sessions','sync_schedule_ids','sync_requests']) {
            db.prepare(`DELETE FROM ${table} WHERE account=?`).run(account)
          }
          for (const table of ['completions','habit_relationships','goals','xp_events','milestones','portable_metadata','habits']) {
            db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(account)
          }
          db.prepare('DELETE FROM challenges WHERE owner_id=?').run(account)
          for (let i = 0; i < size / 2; i++) createScaleHabit.run(`laptop-${size}-${i}`,account,`Laptop ${i}`,fixtureTime)
        })()
        scale = size
      }
      else if (req.url === '/scale-conflict') {
        const id = `laptop-${scale}-0`
        captureTrackerWrite(db,store,backup,account,() =>
          db.prepare('UPDATE habits SET name=? WHERE user_id=? AND id=?').run('Laptop conflict',account,id),id)
      }
      else if (req.url === '/scale-count') {
        const count = db.prepare('SELECT count(*) AS n FROM habits WHERE user_id=?').get(account).n
        const receipts = db.prepare('SELECT count(*) AS n FROM sync_receipts WHERE account=?').get(account).n
        return reply(200,{ count,receipts })
      }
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
      else if (req.url === '/fail-next-push') failNextPush = true
      else if (req.url === '/fail-next-pull') failNextPull = true
      else if (req.url === '/tracker-habit') {
        const habit = db.prepare('SELECT name FROM habits WHERE user_id=? AND id=?').get(account,body.id)
        const completions = db.prepare('SELECT count(*) AS n FROM completions WHERE user_id=? AND habit_id=?').get(account,body.id).n
        const xp = db.prepare('SELECT COALESCE(sum(amount),0) AS n FROM xp_events WHERE user_id=? AND habit_id=?').get(account,body.id).n
        return reply(200, { name: habit?.name ?? null, count: db.prepare('SELECT count(*) AS n FROM habits WHERE user_id=?').get(account).n,
          completions,xp })
      }
      else if (req.url === '/tracker-write') {
        const write = () => {
          if (body.remove === 'true') {
            db.prepare(`INSERT INTO xp_events
              SELECT x.completion_id,'reverse',x.user_id,x.habit_id,x.day,-x.amount,?
              FROM xp_events x JOIN completions c ON c.id=x.completion_id
              WHERE x.user_id=? AND x.habit_id=? AND x.kind='award'
              ON CONFLICT(completion_id,kind) DO NOTHING`).run(new Date().toISOString(),account,body.id)
            db.prepare('DELETE FROM completions WHERE user_id=? AND habit_id=?').run(account,body.id)
            return db.prepare('DELETE FROM habits WHERE user_id=? AND id=?').run(account,body.id)
          }
          db.prepare(`INSERT INTO habits (id,user_id,name,description,category,icon,type,frequency,start_date,points,priority,
            reminder_time,is_archived,created_at,schedule_history,xp_value)
            VALUES(?,?,?,'','General','⭐','binary','{"type":"daily"}','2026-01-01',1,'medium',NULL,0,?,'[]',10)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE habits.user_id=excluded.user_id`).run(body.id,account,body.name,fixtureTime)
        }
        if (store.active(account)) captureTrackerWrite(db, store, backup, account, write)
        else write()
      }
      else if (req.url === '/wrong-san') control.setSecureContext({ ...wrongSan, minVersion: 'TLSv1.2' })
      else return reply(404, {})
      reply(200, {})
    } catch { reply(409, {}) }
  })
  control.requestTimeout = 8000
  control.headersTimeout = 8000
  await new Promise((resolve, reject) => {
    control.once('error', reject)
    control.listen(0, HOST_LOOPBACK, resolve)
  })
  const ready = {
    control: control.address().port, pairing: payload.pair, device: payload.device,
    anchor: authority.server.cert.raw.toString('base64url'), fingerprint: fingerprint(authority.server.cert.raw),
  }
  await fs.writeFile(path.join(directory, 'ready.tmp'), JSON.stringify(ready), { mode: 0o600 })
  await fs.rename(path.join(directory, 'ready.tmp'), path.join(directory, 'ready.json'))
  process.once('SIGTERM', () => {
    service.close()
    closeRelays?.()
    control.closeAllConnections()
    control.close(() => { db.close() })
  })
}
main(process.argv[2], process.argv[3] === '--release-upgrade').catch(error => {
  const message = 'Pairing enrollment TLS did not verify for the advertised IP'
  console.error(error.message === message ? message : 'Pairing TLS fixture could not start')
  // Stop any listeners opened before startup failed. The runner owns the IP alias.
  process.exit(1)
})
