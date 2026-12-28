const assert = require('node:assert/strict')
const { readFileSync, mkdtempSync, rmSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { test } = require('node:test')
const Database = require('better-sqlite3')
const { migratePortableBackup } = require('../server/portable-migration.cjs')
const { portableBackup } = require('../server/portable-backup.cjs')
const { pack, unpack, zip, hash, validate } = require('../server/portable-archive.cjs')
const { pairingStore } = require('../server/pairing-store.cjs')
const { syncStore } = require('../server/sync-store.cjs')
const { syncDomain } = require('../server/sync-domain.cjs')
const { captureTrackerWrite } = require('../server/sync-capture.cjs')
const installProgress = require('../server/progress.cjs')
const fixture = require('../shared/fixtures/stage-f1-portable-v1.json')
const divergence = require('../shared/fixtures/stage-f1-goal-archive-review.json')
const stamp = fixture.exportedAt
const bytes = (rows = fixture.records) => pack(fixture.source, rows, stamp)
const habitId = fixture.records[0].data.id
const owner = 'owner-example'
const outsider = 'other-example'

function database(path = ':memory:') {
  const db = new Database(path)
  db.pragma('foreign_keys=ON')
  db.exec(readFileSync(join(__dirname, 'fixtures/laptop-stage-e.sql'), 'utf8'))
  const user = db.prepare("INSERT INTO users VALUES (?,?,?,'private-password-test',NULL,'{}',?)")
  user.run(owner, 'Owner', 'owner@example.invalid', stamp)
  user.run(outsider, 'Other Account', 'other@example.invalid', stamp)
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('private-session-test', outsider, 4102444800000)
  migratePortableBackup(db)
  return db
}
const previewAndApply = (svc, archive, mode = 'merge', account = owner) =>
  svc.apply(account, archive, svc.preview(account, archive).token, mode)
const rowsOf = (b) => unpack(b).records

test('portable codec rejects wrong digest, malformed framing, duplicates, invalid references and invalid versions', () => {
  const original = bytes()
  assert.deepEqual(rowsOf(original), fixture.records)
  assert.deepEqual(rowsOf(bytes([])), [])
  const altered = Buffer.from(original)
  altered[90] ^= 1
  assert.throws(() => unpack(altered), /checksum/)
  assert.throws(() => unpack(original.subarray(0, original.length - 1)), /ZIP/)
  assert.throws(() => unpack(zip([Buffer.from('{"format":"habitline-backup","version":2}'), Buffer.alloc(0)])), /version/)
  assert.throws(() => unpack(zip([Buffer.from('{"format":"one","format":"habitline-backup","version":1}'), Buffer.alloc(0)])), /Duplicate/)
  const manifest = { ...unpack(original).manifest, sha256: 'f'.repeat(64) }
  const content = Buffer.from(fixture.records.map(row => JSON.stringify(row) + '\n').join(''))
  assert.throws(() => unpack(zip([Buffer.from(JSON.stringify(manifest)), content])), /SHA-256/)
  assert.throws(() => validate([...fixture.records, fixture.records[2]]), /Duplicate/)
  assert.throws(() => validate([fixture.records[2]]), /invalid habit/)
  const xpReversal = fixture.records.find(row => row.type === 'xp' && row.data.kind === 'reverse')
  assert.throws(() => validate([xpReversal]), /original award/)
})

test('large archives remain exact and reject the record bound', () => {
  const rows = Array.from({ length: 3500 }, (_, n) => ({
    type: 'milestone', data: { ...fixture.records.find(row => row.type === 'milestone').data, subject: 'synthetic-' + n },
  }))
  assert.equal(rowsOf(bytes(rows)).length, 3500)
  assert.throws(() => bytes(Array(20001).fill(rows[0])), /too many/)
  assert.equal(hash(bytes()), fixture.wireSha256)
})

function scaleArchive(size, invalid) {
  const exemplar = fixture.records.find(row => row.type === 'milestone')
  const lines = [JSON.stringify(fixture.records.find(row => row.type === 'completion'))]
  for (let i = 0; i < size - fixture.records.length; i++) {
    lines.push(JSON.stringify({ ...exemplar,data: { ...exemplar.data,subject: 'scale-' + i } }))
  }
  const child = fixture.records.find(row => row.type === 'link')
  const tail = fixture.records.filter(row => row !== child && JSON.stringify(row) !== lines[0])
  for (const row of tail) lines.push(JSON.stringify(row))
  lines.push(invalid === 'syntax' ? '{"type":' : JSON.stringify(invalid === 'reference' ?
    { ...child,data: { ...child.data,second: 'unknown-habit' } } : invalid === 'duplicate' ?
      { ...exemplar,data: { ...exemplar.data,subject: 'scale-0' } } : child))
  const content = Buffer.from(lines.join('\n') + '\n')
  const manifest = { ...unpack(bytes()).manifest,bytes: content.length,sha256: hash(content) }
  manifest.records.milestone += size - fixture.records.length + Number(invalid === 'duplicate')
  if (invalid === 'duplicate') manifest.records.link--
  return zip([Buffer.from(JSON.stringify(manifest)),content])
}

for (const size of [100,1000,10000,20000]) {
  test(`bounded F1 merge of ${size} records`, t => {
    const folder = mkdtempSync(join(tmpdir(),'habitline-f1-scale-'))
    const db = database(join(folder,'target.db'))
    try {
      const archive = scaleArchive(size)
      const svc = portableBackup(db)
      db.pragma('journal_mode=WAL')
      pairingStore(db)
      const identity = { account: owner,device: randomUUID() }
      db.prepare('INSERT INTO pairing_devices VALUES (?,?,?,?,?,?,?,1,2,1,NULL,NULL)').run(
        identity.device,owner,fixture.source.installation,fixture.source.profile,'fixture-identity','fixture-key','phone')
      const journal = syncStore(db,{ apply: syncDomain(db,svc) })
      db.transaction(() => journal.openConfirmed(identity))()
      const journalCount = () => db.prepare('SELECT count(*) AS n FROM sync_stream WHERE account=?').get(owner).n
      global.gc?.()
      const before = process.resourceUsage().maxRSS
      const heapBefore = process.memoryUsage().heapUsed
      const start = performance.now()
      const planned = svc.preview(owner,archive)
      const previewMs = performance.now() - start
      assert.equal(planned.added,size)
      const startApply = performance.now()
      assert.equal(captureTrackerWrite(db,journal,svc,owner,() => svc.apply(owner,archive,planned.token,'merge')).added,size)
      const applyMs = performance.now() - startApply
      const emitted = journalCount()
      assert.ok(emitted >= size - fixture.records.length)
      const replay = svc.preview(owner,archive)
      assert.equal(replay.matched,size)
      assert.equal(replay.added,0)
      assert.equal(captureTrackerWrite(db,journal,svc,owner,() => svc.apply(owner,archive,replay.token,'merge')).added,0)
      assert.equal(journalCount(),emitted)
      assert.equal(db.prepare("SELECT count(*) AS n FROM portable_metadata WHERE type='imported-completion'").get().n,2)
      assert.equal(db.prepare("SELECT amount FROM xp_events WHERE kind='reverse'").get().amount,
        fixture.records.find(row => row.type === 'xp' && row.data.kind === 'reverse').data.amount)
      assert.deepEqual(db.pragma('foreign_key_check'),[])
      assert.deepEqual(db.pragma('quick_check'),[{ quick_check: 'ok' }])
      assert.equal(db.prepare('SELECT count(*) AS n FROM temp.portable_work').get().n,0)
      global.gc?.()
      const retained = process.memoryUsage().heapUsed
      if (global.gc) assert.ok(retained - heapBefore < 4 * 1024 * 1024)
      t.diagnostic(JSON.stringify({ records: size,archiveBytes: archive.length,previewMs: Math.round(previewMs),
        applyMs: Math.round(applyMs),baselineRssMiB: before / 1024,peakRssMiB: process.resourceUsage().maxRSS / 1024,
        baselineHeapMiB: heapBefore / 1048576,retainedHeapMiB: retained / 1048576 }))
    } finally { db.close(); rmSync(folder,{ recursive: true,force: true }) }
  })
}

test('distant duplicate, late bad reference, late malformed line, and interrupted pages leave F1 retryable', () => {
  const db = database()
  try {
    let interruption
    const svc = portableBackup(db,100,phase => { if (phase === interruption) throw new Error('Interrupted ' + phase) })
    const archive = scaleArchive(1000)
    for (const [invalid, message] of [['duplicate',/Duplicate/],['reference',/Invalid habit relationship/],['syntax',/Invalid backup JSON/]]) {
      assert.throws(() => svc.preview(owner,scaleArchive(1000,invalid)),message)
      assert.deepEqual(rowsOf(svc.export(owner)),[])
      assert.equal(db.prepare('SELECT count(*) AS n FROM temp.portable_work').get().n,0)
    }
    const reviewed = svc.preview(owner,archive)
    for (interruption of ['stage','apply-page']) {
      assert.throws(() => svc.apply(owner,archive,reviewed.token,'merge'),/Interrupted/)
      assert.deepEqual(rowsOf(svc.export(owner)),[])
      assert.equal(db.prepare('SELECT count(*) AS n FROM portable_metadata').get().n,0)
    }
    interruption = null
    assert.equal(svc.apply(owner,archive,reviewed.token,'merge').added,1000)
    assert.equal(svc.preview(owner,archive).matched,1000)
  } finally { db.close() }
})

test('account-scoped merge is replay-safe and preserves no-XP marks, reversals, ownership and source fields', () => {
  const db = database()
  try {
    const svc = portableBackup(db)
    const original = bytes()
    assert.equal(svc.preview(owner, original).added, fixture.records.length)
    previewAndApply(svc, original)
    assert.equal(svc.preview(owner, original).matched, fixture.records.length)
    assert.equal(previewAndApply(svc, original).added, 0)
    const exported = svc.export(owner)
    assert.equal(exported.includes('private-password-test'), false)
    assert.equal(exported.includes('private-session-test'), false)
    assert.deepEqual(rowsOf(exported).map(({ type, data }) => ({ type, data })), fixture.records)
    assert.ok(rowsOf(exported).every(row => row.origin?.installation === fixture.source.installation))
    assert.equal(db.prepare('SELECT completed_at FROM completions WHERE id=?').get(fixture.records[2].data.id).completed_at, null)
    assert.equal(db.prepare('SELECT count(*) AS n FROM xp_events').get().n, 3)
    assert.deepEqual(rowsOf(svc.export(outsider)), [])
    assert.equal(svc.preview(outsider, original).canMerge, false)
    const cross = svc.preview(owner, original).token
    assert.throws(() => svc.apply(outsider, original, cross, 'merge'), /preview changed/)
  } finally { db.close() }
})

test('an interrupted merge does not retain any imported rows or provenance', () => {
  const db = database()
  try {
    const faulty = portableBackup(db, 100, (point) => {
      if (point === 'xp') throw new Error('injected merge interruption')
    })
    assert.throws(() => previewAndApply(faulty, bytes()), /injected merge interruption/)
    assert.deepEqual(rowsOf(portableBackup(db).export(owner)), [])
    assert.equal(db.prepare('SELECT count(*) AS n FROM portable_metadata').get().n, 0)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  } finally { db.close() }
})

test('replacement, stale previews, protected shared links and failure-injected rollback preserve other accounts', () => {
  const db = database()
  try {
    const svc = portableBackup(db)
    const original = bytes()
    previewAndApply(svc, original)
    const empty = bytes([])
    const stale = svc.preview(owner, empty)
    db.prepare('UPDATE habits SET name=? WHERE id=?').run('Concurrent edit', habitId)
    assert.throws(() => svc.apply(owner, empty, stale.token, 'replace'), /preview changed/)
    const before = rowsOf(svc.export(owner))
    const conflictingDeletion = bytes([{ type: 'delete', data: { entity: 'habit', id: habitId, at: stamp } }])
    const deletionPreview = svc.preview(owner, conflictingDeletion)
    assert.equal(deletionPreview.canReplace, false)
    assert.match(deletionPreview.blocked.join(' '), /deletion record conflicts/)
    assert.throws(() => svc.apply(owner, conflictingDeletion, deletionPreview.token, 'replace'), /conflicts/)

    const faulty = portableBackup(db, 100, (point) => {
      if (point === 'completion') throw new Error('injected write failure')
    })
    assert.throws(() => previewAndApply(faulty, empty, 'replace'), /injected/)
    assert.deepEqual(rowsOf(svc.export(owner)), before)
    assert.throws(() => svc.recovery(owner), /No tracker replacement/)

    db.prepare("INSERT INTO challenges VALUES ('shared',?,'friends',NULL,'Shared','','2026-01-01','2026-01-05',1,'count',NULL)").run(owner)
    db.prepare("INSERT INTO challenge_members VALUES ('shared',?,'active',NULL,NULL)").run(owner)
    db.prepare("INSERT INTO challenge_habits VALUES ('shared',?,?)").run(owner, habitId)
    assert.equal(svc.preview(owner, empty).protectedRemoval, 1)
    assert.throws(() => previewAndApply(svc, empty, 'replace'), /conflicts/)
    db.prepare("DELETE FROM challenges WHERE id='shared'").run()
    previewAndApply(svc, empty, 'replace')
    const recovery = svc.recovery(owner)
    assert.deepEqual(rowsOf(recovery), before)
    assert.throws(() => svc.recovery(outsider), /No tracker replacement/)
    previewAndApply(svc, recovery, 'replace')
    assert.deepEqual(rowsOf(svc.export(owner)), before)
    assert.equal(db.prepare('SELECT token_hash FROM sessions WHERE user_id=?').get(outsider).token_hash, 'private-session-test')
  } finally { db.close() }
})

test('portable imports skip milestone backfill and replacement preserves earned claims', () => {
  const db = database()
  try {
    const svc = portableBackup(db)
    const reexport = () => unpack(svc.export(owner))
    const baseClaim = fixture.records.find(row => row.type === 'milestone')
    const baseGoal = fixture.records.find(row => row.type === 'goal')
    const expectedClaim = { ...baseClaim, origin: {
      platform: fixture.source.platform, installation: fixture.source.installation, profile: fixture.source.profile,
    } }
    previewAndApply(svc, bytes())
    const noClaim = { type: 'goal', data: { ...baseGoal.data, id: 'historical-no-claim' } }
    const nextClaim = { type: 'goal', data: { ...baseGoal.data, id: 'next-local-claim', target: 2 } }
    const replacementRows = [...fixture.records.filter(row => row.type !== 'milestone'), noClaim, nextClaim]
    previewAndApply(svc, bytes(replacementRows))
    const oldMark = fixture.records.find(row => row.type === 'completion' && row.data.habit === habitId)
    const ledger = () => db.prepare('SELECT * FROM xp_events ORDER BY rowid').all()
    const xpBefore = ledger()
    const claimRows = () => reexport().records.filter(row => row.type === 'milestone')
    const routes = new Map()
    const app = Object.fromEntries(['get', 'post', 'patch', 'delete'].map(method =>
      [method, (route, _auth, handler) => routes.set(method + route, handler)]))
    const today = '2026-01-03'
    const progress = installProgress({ app, db, requireUser() {}, localToday: () => today,
      invalid: message => Error(message), id: () => 'unused', validDate: () => true })
    const read = route => {
      let value
      routes.get('get/api/' + route)({ userId: owner, query: {} }, { json(result) { value = result } })
      return value
    }
    const readTwice = () => {
      const first = read('milestones').milestones
      assert.deepEqual(read('milestones').milestones, first)
      assert.deepEqual(claimRows(), [expectedClaim])
      assert.deepEqual(ledger(), xpBefore)
    }

    assert.equal(db.prepare("SELECT value FROM portable_metadata WHERE user_id=? AND type='imported-completion' AND record_id=?")
      .get(owner, oldMark.data.id).value, 'true')
    assert.equal(read('goals').goals.find(goal => goal.id === noClaim.data.id).completed, 1)
    readTwice()
    // Earlier F1 persisted a foreign origin but no separate import marker.
    db.prepare("DELETE FROM portable_metadata WHERE user_id=? AND type='imported-completion' AND record_id=?")
      .run(owner, oldMark.data.id)
    readTwice()

    const changedClaim = { ...baseClaim, data: { ...baseClaim.data, day: '2026-01-03' } }
    const conflicting = svc.preview(owner, bytes([...replacementRows, changedClaim]))
    assert.equal(conflicting.canMerge, false)
    assert.equal(conflicting.canReplace, false)

    // An archive from this destination still records arrival through the restore path.
    const own = reexport()
    const restoredLocal = { type: 'completion', data: {
      ...oldMark.data, id: 'same-installation-restore', habit: fixture.records[1].data.id,
    } }
    const sameInstallation = pack(own.manifest.source,
      [...own.records.filter(row => row.type !== 'milestone'), restoredLocal], stamp)
    assert.equal(svc.preview(owner, sameInstallation).replaceRemoves, 0)
    previewAndApply(svc, sameInstallation, 'replace')
    assert.equal(reexport().records.find(row => row.data.id === restoredLocal.data.id).origin, undefined)
    assert.equal(db.prepare("SELECT value FROM portable_metadata WHERE user_id=? AND type='imported-completion' AND record_id=?")
      .get(owner, restoredLocal.data.id).value, 'true')
    readTwice()
    assert.equal(claimRows()[0].data.day, baseClaim.data.day)

    db.prepare('INSERT INTO completions VALUES (?,?,?,?,?,?)').run('local-mark', owner, habitId, today, stamp, 4)
    const habit = db.prepare('SELECT * FROM habits WHERE id=?').get(habitId)
    progress.syncHabit(owner, habit, today)
    assert.equal(read('milestones').milestones.find(row => row.subjectId === nextClaim.data.id).earnedOn, today)
    assert.deepEqual(claimRows().find(row => row.data.subject === baseClaim.data.subject), expectedClaim)
    assert.deepEqual(ledger(), xpBefore)
  } finally { db.close() }
})

test('the proposed post-archive goal rule is intentionally absent from F1 laptop behavior', () => {
  const db = database()
  try {
    const svc = portableBackup(db)
    previewAndApply(svc, bytes())
    db.prepare('UPDATE habits SET is_archived=1 WHERE id=?').run(divergence.habit)
    db.prepare('DELETE FROM completions WHERE habit_id=?').run(divergence.habit)
    db.prepare('INSERT INTO completions VALUES (?,?,?,?,?,?)').run('historical-boundary',owner,divergence.habit,divergence.day,null,2)
    const routes = new Map()
    const app = Object.fromEntries(['get','post','patch','delete'].map(method =>
      [method, (route, _auth, handler) => routes.set(method + route, handler)]))
    installProgress({ app, db, requireUser: () => {}, localToday: () => divergence.today,
      invalid: message => Error(message), id: () => 'goal-id', validDate: () => true })
    routes.get('get/api/goals')({ userId: owner, query: {} }, { json(result) {
      assert.equal(result.goals.find(g => g.id === divergence.goal).completed, divergence.expected.laptop)
    } })
  } finally { db.close() }
})
