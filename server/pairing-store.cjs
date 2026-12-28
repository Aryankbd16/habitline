const { createPublicKey, randomUUID } = require('node:crypto')
const { canonicalDeviceKey, decode } = require('./pairing-certificates.cjs')

function pairingStore(db) {
  db.transaction(() => db.exec(
    "CREATE TABLE IF NOT EXISTS pairing_network (" +
    "  singleton INTEGER PRIMARY KEY CHECK(singleton=1), account TEXT NOT NULL REFERENCES users(id)," +
    "  adapter TEXT NOT NULL, ip TEXT NOT NULL, prefix INTEGER NOT NULL, port INTEGER NOT NULL" +
    ");" +
    "CREATE TABLE IF NOT EXISTS pairing_devices (" +
    "  id TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES users(id), installation TEXT NOT NULL," +
    "  profile TEXT NOT NULL, identity TEXT NOT NULL, public_key TEXT NOT NULL, name TEXT NOT NULL," +
    "  created INTEGER NOT NULL, activation_deadline INTEGER NOT NULL, paired INTEGER," +
    "  last_seen INTEGER, revoked INTEGER" +
    ");" +
    "CREATE UNIQUE INDEX IF NOT EXISTS pairing_device_installation ON pairing_devices(installation) WHERE revoked IS NULL;" +
    "CREATE UNIQUE INDEX IF NOT EXISTS pairing_device_identity ON pairing_devices(identity) WHERE revoked IS NULL;" +
    "CREATE INDEX IF NOT EXISTS pairing_device_account ON pairing_devices(account);" +
    "CREATE TABLE IF NOT EXISTS pairing_certificates (" +
    "  fingerprint TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES pairing_devices(id)," +
    "  certificate TEXT NOT NULL, expires INTEGER NOT NULL," +
    "  state TEXT NOT NULL CHECK(state IN ('pending','current','retired'))" +
    ");" +
    "CREATE UNIQUE INDEX IF NOT EXISTS pairing_certificate_pending ON pairing_certificates(device) WHERE state='pending';" +
    "CREATE UNIQUE INDEX IF NOT EXISTS pairing_certificate_current ON pairing_certificates(device) WHERE state='current';"
  )).immediate()

  const configuration = db.prepare('SELECT account,adapter AS name,ip,prefix,port FROM pairing_network WHERE singleton=1')
  const activeByIdentity = db.prepare('SELECT id FROM pairing_devices WHERE revoked IS NULL AND (installation=? OR identity=?)')
  const legacyLiveKeys = db.prepare('SELECT public_key FROM pairing_devices WHERE revoked IS NULL')
  const cancelUnpaired = db.prepare('UPDATE pairing_devices SET revoked=? WHERE revoked IS NULL AND paired IS NULL')
  const recordDevice = db.prepare('INSERT INTO pairing_devices VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)')
  const recordCert = db.prepare("INSERT INTO pairing_certificates VALUES (?,?,?,?, 'pending')")
  const peer = db.prepare("SELECT d.*,c.fingerprint,c.expires,c.state FROM pairing_certificates c JOIN pairing_devices d ON d.id=c.device WHERE c.fingerprint=?")
  const ownedDevice = db.prepare('SELECT id,revoked FROM pairing_devices WHERE id=? AND account=?')
  const pending = db.prepare("SELECT fingerprint,certificate,expires FROM pairing_certificates WHERE device=? AND state='pending'")
  const retirePending = db.prepare("UPDATE pairing_certificates SET state='retired' WHERE device=? AND state='pending'")
  const expireIncomplete = db.prepare('UPDATE pairing_devices SET revoked=? WHERE revoked IS NULL AND paired IS NULL AND activation_deadline<=?')
  const revoke = db.prepare('UPDATE pairing_devices SET revoked=? WHERE id=? AND revoked IS NULL')
  const fingerprints = db.prepare('SELECT fingerprint FROM pairing_certificates WHERE device=?')
  const list = db.prepare(
    'SELECT d.id,d.name,d.identity,d.profile,d.created,d.paired,d.last_seen,d.revoked,' +
    "  (SELECT expires FROM pairing_certificates WHERE device=d.id AND state=CASE WHEN d.paired IS NULL THEN 'pending' ELSE 'current' END) AS expires" +
    ' FROM pairing_devices d WHERE d.account=? ORDER BY d.created DESC LIMIT 100'
  )

  return {
    configuration: () => configuration.get() ?? null,
    setConfiguration: db.transaction((account, selected) => {
      const previous = configuration.get()
      if (previous && previous.account !== account) return false
      if (selected) db.prepare('INSERT OR REPLACE INTO pairing_network VALUES (1,?,?,?,?,?)')
        .run(account, selected.name, selected.ip, selected.prefix, selected.port)
      else db.prepare('DELETE FROM pairing_network').run()
      return true
    }).immediate,
    list(account, now) { expireIncomplete.run(now, now); return list.all(account) },
    cancelUnpaired(now) { cancelUnpaired.run(now) },
    reserve: db.transaction((offer, certificate, now) => {
      expireIncomplete.run(now, now)
      if (activeByIdentity.get(offer.installation, offer.identity)) return null
      // Preserve earlier registrations that saved a noncanonical key encoding.
      for (const saved of legacyLiveKeys.iterate()) {
        const key = createPublicKey({ key: decode(saved.public_key, 160), type: 'spki', format: 'der' })
        if (canonicalDeviceKey(key).identity === offer.identity) return null
      }
      const id = randomUUID()
      recordDevice.run(id, offer.account, offer.installation, offer.profile, offer.identity, offer.publicDer,
        offer.name, now, offer.expires)
      recordCert.run(certificate.fingerprint, id, certificate.certificate, certificate.expires)
      return id
    }).immediate,
    status: db.transaction((fingerprint, now) => {
      const row = peer.get(fingerprint)
      if (!row || row.state === 'retired') return { code: 'unregistered' }
      if (row.revoked !== null) return { code: 'revoked' }
      if (row.expires <= now || row.paired === null && row.activation_deadline <= now) return { code: 'expired' }
      if (row.state === 'pending') {
        db.prepare("UPDATE pairing_certificates SET state='retired' WHERE device=? AND state='current'").run(row.id)
        db.prepare("UPDATE pairing_certificates SET state='current' WHERE fingerprint=?").run(fingerprint)
      }
      db.prepare('UPDATE pairing_devices SET paired=COALESCE(paired,?), last_seen=? WHERE id=?').run(now, now, row.id)
      return { row, device: { id: row.id, identity: row.identity, expires: row.expires } }
    }).immediate,
    forRenewal(fingerprint, now) {
      const row = peer.get(fingerprint)
      return row && row.revoked === null && row.paired !== null && row.state === 'current' &&
        row.expires > now ? row : null
    },
    // Recheck the same authorized certificate in the transaction after signing.
    renew: db.transaction((fingerprint, certificate, now, window) => {
      const row = peer.get(fingerprint)
      if (!row || row.revoked !== null || row.paired === null || row.state !== 'current' ||
        row.expires <= now || row.expires - now > window) return null
      const currentPending = pending.get(row.id)
      if (currentPending && currentPending.expires > now) return currentPending
      retirePending.run(row.id)
      recordCert.run(certificate.fingerprint, row.id, certificate.certificate, certificate.expires)
      return certificate
    }).immediate,
    revoke: db.transaction((account, id, now) => {
      if (!ownedDevice.get(id, account)) return null
      revoke.run(now, id)
      return fingerprints.all(id).map(row => row.fingerprint)
    }).immediate,
    cancelPending: db.transaction((account, id, now) => {
      const result = db.prepare('UPDATE pairing_devices SET revoked=? WHERE id=? AND account=? AND paired IS NULL AND revoked IS NULL')
        .run(now, id, account)
      return result.changes ? fingerprints.all(id).map(row => row.fingerprint) : null
    }).immediate,
    pendingCertificate(id, now) {
      const row = pending.get(id)
      return row && row.expires > now ? row : null
    },
  }
}

module.exports = { pairingStore }
