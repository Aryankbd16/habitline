const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { test } = require('node:test')
const { spawnSync } = require('node:child_process')
const Database = require('better-sqlite3')
const { pairingStore } = require('../server/pairing-store.cjs')
const { unpack, key } = require('../server/portable-archive.cjs')
const { portableBackup } = require('../server/portable-backup.cjs')
const { migratePortableBackup } = require('../server/portable-migration.cjs')
const { syncDomain } = require('../server/sync-domain.cjs')
const { syncStore } = require('../server/sync-store.cjs')
const { syncReconciliation } = require('../server/sync-reconciliation.cjs')
const { captureTrackerWrite } = require('../server/sync-capture.cjs')
const { MAX_OPERATIONS, MAX_FRAME } = require('../server/sync-protocol.cjs')
const portable = require('../shared/fixtures/stage-f1-portable-v1.json')

const stamp = portable.exportedAt
const records = portable.records.filter(row => row.type !== 'xp')
const owner = randomUUID()
const other = randomUUID()

function setup(t, alreadyConfirmed = true, options = {}) {
  const db = new Database(options.file ?? ':memory:', { verbose: options.verbose })
  t.after(() => db.close())
  if (options.file) db.pragma('journal_mode=WAL')
  db.pragma('foreign_keys=ON')
  db.exec(readFileSync(join(__dirname, 'fixtures/laptop-stage-e.sql'), 'utf8'))
  const user = db.prepare("INSERT INTO users VALUES (?,?,?,'fixture-password',NULL,'{}',?)")
  user.run(owner, 'Test Owner', 'owner@example.invalid', stamp)
  user.run(other, 'Other Owner', 'other@example.invalid', stamp)
  migratePortableBackup(db)
  pairingStore(db)
  const identity = { account: owner, device: randomUUID(), installation: portable.source.installation, profile: portable.source.profile }
  db.prepare("INSERT INTO pairing_devices VALUES (?,?,?,?,?,?,?,1,2,1,NULL,NULL)")
    .run(identity.device, identity.account, identity.installation, identity.profile, 'identity', 'fixture-key', 'phone')
  const backup = portableBackup(db)
  const store = syncStore(db, { apply: syncDomain(db, backup) })
  const { generation, session, cursor } = alreadyConfirmed ? db.transaction(() => store.openConfirmed(identity))() : {}
  const frame = { version: 1, generation, session }
  return {
    db, cursor, backup, store, identity, frame,
    push: (...operations) => store.push(identity, { ...frame, operations }).receipts,
    pull: (position = cursor) => store.pull(identity, { ...frame, cursor: position }).operations,
    archive: () => unpack(backup.export(owner)).records,
  }
}

function mirrorThrough(f, mirror, from) {
  const apply = syncDomain(mirror.db,mirror.backup)
  for (const entry of f.pull(from)) {
    if (entry.suppressed) continue
    const op = entry.operation
    mirror.db.transaction(() => {
      assert.equal(apply(owner,op,op.base > 0 ? op : null,f.identity),null)
    })()
  }
  assert.deepEqual(mirror.db.pragma('foreign_key_check'),[])
  assert.equal(mirror.db.pragma('quick_check',{ simple: true }),'ok')
}

test('a dependent arriving first is held, and an explicit fresh operation can follow its parent', t => {
  const f = setup(t), mirror = setup(t,false)
  const row = records.find(record => record.type === 'completion' && record.data.xp !== null)
  const parent = op(records.find(record => record.type === 'habit' && record.data.id === row.data.habit))
  const child = op(row)
  const refused = f.push(child)
  assert.equal(refused[0].outcome,'conflict')
  assert.equal(f.push(parent)[0].outcome,'applied')
  const first = f.store.pull(f.identity,{ ...f.frame,cursor: f.cursor })
  assert.deepEqual(first.operations.map(row => row.operation.id),[parent.id])
  mirrorThrough(f,mirror,f.cursor)
  assert.equal(mirror.db.prepare('SELECT count(*) AS n FROM completions').get().n,0)
  assert.deepEqual(f.push(child),refused)
  const retry = op(row)
  assert.equal(f.push(retry)[0].outcome,'applied')
  assert.equal(f.push(parent,retry).every(receipt => receipt.outcome === 'applied'),true)
  mirrorThrough(f,mirror,first.cursor)
  assert.deepEqual(mirror.db.prepare('SELECT id,habit_id FROM completions').all(),
    f.db.prepare('SELECT id,habit_id FROM completions').all())
  assert.deepEqual(f.db.pragma('foreign_key_check'),[])
})

test('an offline replica respects the parent tombstone and replays the child reversal before it', t => {
  const f = setup(t), mirror = setup(t,false)
  const row = records.find(record => record.type === 'completion' && record.data.xp !== null)
  const parent = op(records.find(record => record.type === 'habit' && record.data.id === row.data.habit))
  const child = op(row)
  assert.equal(f.push(parent,child).every(receipt => receipt.outcome === 'applied'),true)
  const removal = op({ type: 'delete',data: { entity: 'habit',id: parent.id } },{ base: 1,baseOperationId: parent.operationId })
  assert.equal(f.push(removal)[0].outcome,'conflict')
  const award = child.ledger[0]
  const reversal = { type: 'xp',data: { ...award.data,kind: 'reverse',amount: -award.data.amount,at: stamp } }
  const undo = op({ type: 'delete',data: { entity: 'completion',id: child.id } },
    { base: 1,baseOperationId: child.operationId,ledger: [award,reversal] })
  assert.equal(f.push(undo,{ ...removal,operationId: randomUUID() }).every(receipt => receipt.outcome === 'applied'),true)
  const stale = op(row)
  assert.equal(f.push(stale)[0].outcome,'conflict')
  assert.deepEqual(f.pull().map(row => row.suppressed === true),[true,true,false,false])
  mirrorThrough(f,mirror,f.cursor)
  for (const replica of [f,mirror]) {
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM habits').get().n,0)
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM completions').get().n,0)
    assert.equal(replica.db.prepare('SELECT sum(amount) AS n FROM xp_events').get().n,0)
    assert.deepEqual(replica.db.pragma('foreign_key_check'),[])
  }
})

test('goal and link deletions converge independently of related habit edits', t => {
  const f = setup(t), mirror = setup(t,false)
  const habits = records.filter(row => row.type === 'habit').map(row => op(row))
  const linked = records.filter(row => ['goal','link'].includes(row.type)).map(row => op(row))
  assert.equal(f.push(...habits,...linked).every(receipt => receipt.outcome === 'applied'),true)
  const first = f.store.pull(f.identity,{ ...f.frame,cursor: f.cursor })
  mirrorThrough(f,mirror,f.cursor)
  const changed = op({ ...habits[0].record,data: { ...habits[0].record.data,name: 'Edited while offline' } },
    { kind: 'update',base: 1,baseOperationId: habits[0].operationId })
  const removals = linked.map(item => op({ type: 'delete',data: { entity: item.entity,id: item.id } },
    { base: 1,baseOperationId: item.operationId }))
  assert.equal(f.push(...removals,changed).every(receipt => receipt.outcome === 'applied'),true)
  mirrorThrough(f,mirror,first.cursor)
  for (const replica of [f,mirror]) {
    assert.equal(replica.db.prepare('SELECT name FROM habits WHERE id=?').get(changed.id).name,'Edited while offline')
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM goals').get().n,0)
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM goal_habits').get().n,0)
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM habit_relationships').get().n,0)
    assert.deepEqual(replica.db.pragma('foreign_key_check'),[])
  }
})

test('a goal update that references a not-yet-delivered habit preserves its prior links', t => {
  const f = setup(t), mirror = setup(t,false)
  const [existing,late] = records.filter(row => row.type === 'habit').map(row => op(row))
  const row = records.find(row => row.type === 'goal')
  const goal = op({ ...row,data: { ...row.data,habits: [existing.id] } })
  assert.equal(f.push(existing,goal).every(receipt => receipt.outcome === 'applied'),true)
  const first = f.store.pull(f.identity,{ ...f.frame,cursor: f.cursor })
  mirrorThrough(f,mirror,f.cursor)
  const edited = op({ ...goal.record,data: { ...goal.record.data,habits: [late.id] } },
    { kind: 'update',base: 1,baseOperationId: goal.operationId })
  assert.equal(f.push(edited)[0].outcome,'conflict')
  const links = replica => replica.db.prepare('SELECT habit_id FROM goal_habits WHERE goal_id=?').all(goal.id)
  assert.deepEqual(links(f),[{ habit_id: existing.id }])
  assert.deepEqual(links(mirror),links(f))
  assert.equal(f.push(late,{ ...edited,operationId: randomUUID() }).every(receipt => receipt.outcome === 'applied'),true)
  mirrorThrough(f,mirror,first.cursor)
  assert.deepEqual(links(f),[{ habit_id: late.id }])
  assert.deepEqual(links(mirror),links(f))
  assert.deepEqual(f.db.pragma('foreign_key_check'),[])
})

test('archive versus schedule edit preserves the candidate and repeated sync keeps the reviewed archive', t => {
  const f = setup(t), mirror = setup(t,false)
  const row = records.find(row => row.type === 'habit')
  const parent = op({ ...row,data: { ...row.data,revisions: row.data.revisions.map(revision => ({ ...revision,archived: false })) } })
  assert.equal(f.push(parent)[0].outcome,'applied')
  const first = f.store.pull(f.identity,{ ...f.frame,cursor: f.cursor })
  mirrorThrough(f,mirror,f.cursor)
  const record = parent.record
  const change = (kind,patch) => op({ ...record,data: { ...record.data,revisions: record.data.revisions.map((row,index,revisions) =>
    index === revisions.length - 1 ? { ...row,...patch } : row) } },{ kind,base: 1,baseOperationId: parent.operationId })
  const archived = change('archive',{ archived: true })
  const pending = change('update',{ points: 19 })
  assert.equal(f.push(archived)[0].outcome,'applied')
  const rejected = f.push(pending)
  assert.equal(rejected[0].outcome,'conflict')
  const review = f.store.conflicts(f.identity,{ ...f.frame,offset: 0 }).conflict
  assert.equal(review.candidate.record.data.revisions.at(-1).points,19)
  assert.equal(review.authority.operation.record.data.revisions.at(-1).archived,true)
  mirrorThrough(f,mirror,first.cursor)
  const resolution = { ...f.frame,operationId: pending.operationId,authority: archived.operationId }
  assert.deepEqual(f.store['conflict-ack'](f.identity,resolution),{ resolved: true })
  assert.deepEqual(f.push(pending),rejected)
  assert.deepEqual(f.store['conflict-ack'](f.identity,resolution),{ resolved: true })
  assert.equal(f.store.conflicts(f.identity,{ ...f.frame,offset: 0 }).conflict,null)
  assert.equal(mirror.db.prepare('SELECT is_archived FROM habits WHERE id=?').get(parent.id).is_archived,1)
  assert.deepEqual(mirror.db.prepare('SELECT id,points,is_archived FROM habits').all(),
    f.db.prepare('SELECT id,points,is_archived FROM habits').all())
})

test('a downloaded reversal survives a page boundary before its parent tombstone', t => {
  const f = setup(t), mirror = setup(t,false)
  const mark = records.find(row => row.type === 'completion' && row.data.xp !== null)
  const parent = op(records.find(row => row.type === 'habit' && row.data.id === mark.data.habit))
  assert.equal(f.push(parent)[0].outcome,'applied')
  const completions = [op(mark)]
  for (let index = 1; index < MAX_OPERATIONS; index++) {
    completions.push(op({ ...mark,data: { ...mark.data,id: randomUUID(),xp: null,
      day: '2026-02-' + String(index).padStart(2,'0') } }))
  }
  assert.ok(f.push(...completions).every(receipt => receipt.outcome === 'applied'))
  let cursor = f.cursor
  for (let page = 0; page < 2; page++) {
    const result = f.store.pull(f.identity,{ ...f.frame,cursor })
    mirrorThrough(f,mirror,cursor)
    cursor = result.cursor
  }
  captureTrackerWrite(f.db,f.store,f.backup,owner,() => {
    const award = completions[0].ledger[0].data
    f.db.prepare("INSERT INTO xp_events VALUES (?,'reverse',?,?,?,?,?)")
      .run(award.completion,owner,award.habit,award.day,-award.amount,stamp)
    f.db.prepare('DELETE FROM completions WHERE habit_id=? AND user_id=?').run(parent.id,owner)
    f.db.prepare('DELETE FROM habits WHERE id=? AND user_id=?').run(parent.id,owner)
  })
  const boundary = f.store.pull(f.identity,{ ...f.frame,cursor })
  assert.equal(boundary.operations.length,MAX_OPERATIONS)
  assert.ok(boundary.operations.every(row => row.operation.entity === 'completion' && row.operation.kind === 'delete'))
  assert.deepEqual(f.store.pull(f.identity,{ ...f.frame,cursor }),boundary)
  mirrorThrough(f,mirror,cursor)
  assert.equal(mirror.db.prepare('SELECT sum(amount) AS n FROM xp_events').get().n,0)
  assert.ok(mirror.db.prepare('SELECT 1 FROM habits WHERE id=?').get(parent.id))
  f.store.ack(f.identity,{ ...f.frame,cursor: boundary.cursor,final: false })
  assert.throws(() => f.store.pull(f.identity,{ ...f.frame,cursor }),{ code: 'stale_cursor' })
  mirrorThrough(f,mirror,boundary.cursor)
  assert.equal(mirror.db.prepare('SELECT count(*) AS n FROM habits').get().n,0)
  assert.deepEqual(mirror.db.pragma('foreign_key_check'),[])
})

test('process exit during multi-page capture rolls back tracker and outbox together', { timeout: 20000 }, t => {
  const folder = mkdtempSync(join(tmpdir(),'habitline-capture-crash-'))
  const file = join(folder,'tracker.sqlite')
  const f = setup(t,true,{ file })
  t.after(() => rmSync(folder,{ recursive: true,force: true }))
  for (let i = 0; i < 10; i++) {
    const operations = syntheticGroup(i).slice(0,2).map(row => op(row))
    assert.ok(f.push(...operations).every(receipt => receipt.outcome === 'applied'))
  }
  const simulateExit = `
    const Database = require('better-sqlite3')
    const { portableBackup } = require('./server/portable-backup.cjs')
    const { syncStore } = require('./server/sync-store.cjs')
    const { captureTrackerWrite } = require('./server/sync-capture.cjs')
    const [file,account] = process.argv.slice(1)
    const db = new Database(file)
    db.pragma('foreign_keys=ON')
    const sync = syncStore(db,{ apply: () => null })
    let writes = 0
    const crash = { recordLocal(...args) {
      sync.recordLocal(...args)
      if (++writes === 17) process.exit(73)
    } }
    captureTrackerWrite(db,crash,portableBackup(db),account,() => {
      db.prepare("UPDATE habits SET name='Crash edit' WHERE user_id=?").run(account)
    })
  `
  const result = spawnSync(process.execPath,['-e',simulateExit,file,owner],{ cwd: join(__dirname,'..'),encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status,73,result.stderr)
  const verify = new Database(file)
  try {
    assert.equal(verify.prepare("SELECT count(*) AS n FROM habits WHERE name='Crash edit'").get().n,0)
    assert.equal(verify.prepare('SELECT count(*) AS n FROM sync_stream').get().n,20)
    captureTrackerWrite(f.db,f.store,f.backup,owner,() => {
      f.db.prepare("UPDATE habits SET name='Committed edit' WHERE user_id=?").run(owner)
    })
    assert.equal(verify.prepare("SELECT count(*) AS n FROM habits WHERE name='Committed edit'").get().n,20)
    assert.equal(verify.prepare('SELECT count(*) AS n FROM sync_stream WHERE revision=2').get().n,20)
    assert.deepEqual(verify.pragma('foreign_key_check'),[])
  } finally { verify.close() }
})

test('review stages independent histories without changing either tracker and binds approval to laptop changes', t => {
  const f = setup(t,false)
  const service = syncReconciliation(f.db,f.store,f.backup)
  const fixture = portable.records.find(row => row.type === 'habit')
  const laptop = op(fixture)
  const phone = op({ ...fixture, data: { ...fixture.data, id: randomUUID(), name: 'Phone-only habit',
    revisions: fixture.data.revisions.map(revision => ({ ...revision, id: randomUUID() })) } })
  const insert = () => f.backup.applyReplicaRecords(owner,[laptop.record],portable.source)
  f.db.transaction(insert)()
  const initial = { version: 1,recovery: false, snapshot: 'a'.repeat(64),xpStep: 100 }
  const { review } = service['review-start'](f.identity,initial)
  service['review-add'](f.identity,{ version: 1,review,operations: [phone] })
  assert.equal(service['review-start'](f.identity,initial).staged,1)
  service['review-add'](f.identity,{ version: 1,review,operations: [phone] })
  const preview = service['review-preview'](f.identity,{ version: 1,review })
  assert.deepEqual([preview.upload,preview.download,preview.skip,preview.resolve],[1,1,0,0])
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM habits').get().n,1)
  assert.equal(f.store.active(owner),false)
  f.db.prepare('UPDATE habits SET name=? WHERE id=?').run('Laptop changed during review',laptop.id)
  const confirm = token => service['review-confirm'](f.identity,{ version: 1,review,confirmation: token })
  assert.throws(() => confirm(preview.confirmation),{ code: 'review_changed' })
  const fresh = service['review-preview'](f.identity,{ version: 1,review })
  const approved = confirm(fresh.confirmation)
  const frame = { version: 1,generation: approved.generation,session: approved.session }
  assert.equal(confirm(fresh.confirmation).session,approved.session)
  assert.equal(f.store.push(f.identity,{ ...frame,operations: [phone] }).receipts[0].outcome,'applied')
  assert.equal(f.store.push(f.identity,{ ...frame,operations: [phone] }).receipts[0].outcome,'applied')
  assert.deepEqual(f.archive().map(row => row.data.name).sort(),['Laptop changed during review','Phone-only habit'])
  const first = f.store.pull(f.identity,{ ...frame,cursor: approved.cursor })
  assert.equal(first.operations.length,2)
  f.store.ack(f.identity,{ ...frame,cursor: first.cursor,final: true })

  captureTrackerWrite(f.db,f.store,f.backup,owner,() => {
    f.db.prepare('UPDATE habits SET name=? WHERE id=?').run('Laptop incremental edit',laptop.id)
  })
  const edit = f.store.pull(f.identity,{ ...frame,cursor: first.cursor }).operations[0]
  assert.equal(edit.operation.record.data.name,'Laptop incremental edit')
  assert.equal(edit.revision,2)
  const conflicting = op({ ...laptop.record,data: { ...laptop.record.data,name: 'Phone conflicting edit' } }, {
    kind: 'update',base: 1,baseOperationId: first.operations[0].operation.operationId,
  })
  assert.equal(f.store.push(f.identity,{ ...frame,operations: [conflicting] }).receipts[0].outcome,'conflict')
  const details = f.store.conflicts(f.identity,{ ...frame,offset: 0 }).conflict
  assert.equal(details.candidate.record.data.name,'Phone conflicting edit')
  assert.equal(details.authority.operation.record.data.name,'Laptop incremental edit')
  const resolution = { ...frame,operationId: conflicting.operationId,authority: edit.operation.operationId }
  assert.deepEqual(f.store['conflict-ack'](f.identity,resolution),{ resolved: true })
  assert.deepEqual(f.store['conflict-ack'](f.identity,resolution),{ resolved: true })
  assert.equal(f.store.status(f.identity,{ version: 1 }).conflicts,0)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM sync_conflicts').get().n,1)

  const recovery = service['review-start'](f.identity,{ ...initial,recovery: true }).review
  const token = service['review-preview'](f.identity,{ version: 1,review: recovery }).confirmation
  const reset = service['review-confirm'](f.identity,{ version: 1,review: recovery,confirmation: token })
  assert.notEqual(reset.session,approved.session)
  assert.throws(() => f.store.pull(f.identity,{ ...frame,cursor: first.cursor }),{ code: 'initial_confirmation_required' })
  assert.equal(f.store.pull(f.identity,{ ...frame,session: reset.session,cursor: reset.cursor }).operations.length,3)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM sync_receipts').get().n,2)
})

test('a schedule ID already held by another habit cannot invalidate exported history', t => {
  const f = setup(t)
  const record = portable.records.find(row => row.type === 'habit')
  const first = op(record)
  const collision = op({ ...record,data: { ...record.data,id: randomUUID() } })
  assert.equal(f.push(first)[0].outcome,'applied')
  assert.equal(f.push(collision)[0].outcome,'conflict')
  assert.equal(f.db.prepare('SELECT reason FROM sync_conflicts WHERE operation_id=?').get(collision.operationId).reason,
    'schedule_identity_conflict')
  assert.equal(f.archive().length,1)
})

function op(row, opts = {}) {
  const deletion = row.type === 'delete'
  const entity = deletion ? row.data.entity : row.type
  const id = deletion ? row.data.id : key(row).slice(entity.length + 1)
  const ledger = entity === 'completion' ? portable.records.filter(record => record.type === 'xp' && record.data.completion === id) : []
  const record = deletion ? null : row.type === 'habit' ? { ...row,
    data: { ...row.data, reminderTime: null, reminderDays: null } } : row
  return { operationId: randomUUID(), entity, id, kind: deletion ? 'delete' : 'create', schema: 1,
    at: deletion ? row.data.at ?? stamp : stamp, base: 0, baseOperationId: null, ledger, record, ...opts }
}

const syntheticId = (group, slot) => '80000000-0000-4000-8000-' + String(group * 100 + slot).padStart(12,'0')
function syntheticGroup(group) {
  const first = syntheticId(group,0), second = syntheticId(group,1)
  const habit = records.find(row => row.type === 'habit')
  const habitRow = (id, offset) => ({ type: 'habit',data: { ...habit.data,id,name: 'Habit ' + group + '-' + offset,
    revisions: habit.data.revisions.map((revision,index) => ({ ...revision,id: syntheticId(group,offset * 10 + index + 10) })) } })
  return [habitRow(first,0),habitRow(second,1),
    { type: 'completion',data: { id: syntheticId(group,2),habit: first,day: '2026-01-02',at: stamp,points: 12,xp: null } },
    { type: 'link',data: { id: syntheticId(group,3),first,second,kind: 'Related',createdAt: stamp } },
    { type: 'delete',data: { entity: 'completion',id: syntheticId(group,4),at: stamp } }]
}

function* syntheticPages(start, end) {
  let page = []
  for (let group = start; group < end; group++) {
    for (const [index,row] of syntheticGroup(group).entries()) {
      page.push(op(row,{ operationId: syntheticId(group,50 + index) }))
      if (page.length === MAX_OPERATIONS) {
        yield page
        page = []
      }
    }
  }
  if (page.length) yield page
}

const scaleFixtures = process.env.HABITLINE_SYNC_EXTENDED_SCALE ? [100,1000,10000,20000] : [100,1000,10000]
for (const size of scaleFixtures) {
  test('bounded SQLite synchronization with ' + size + ' realistic records', { timeout: 60_000 }, t => {
    const directory = mkdtempSync(join(tmpdir(),'habitline-scale-'))
    let queries = 0, maxTransactionMs = 0, maxBatch = 0, peakRss = process.memoryUsage().rss
    const f = setup(t,false,{ file: join(directory,'laptop.sqlite'),verbose: () => { queries++ } })
    const mirror = setup(t,false,{ file: join(directory,'phone.sqlite') })
    t.after(() => rmSync(directory,{ recursive: true,force: true }))
    const measured = callback => {
      const start = performance.now()
      const value = callback()
      maxTransactionMs = Math.max(maxTransactionMs,performance.now() - start)
      peakRss = Math.max(peakRss,process.memoryUsage().rss)
      return value
    }
    const half = size / 10
    for (let group = 0; group < size / 5; group++) {
      const target = group < half ? f : mirror
      target.db.transaction(() => target.backup.applyReplicaRecords(owner,syntheticGroup(group),portable.source))()
    }
    queries = 0
    global.gc?.()
    const baseRss = process.memoryUsage().rss
    const baseHeap = process.memoryUsage().heapUsed
    const baseHighWater = process.resourceUsage().maxRSS
    const started = performance.now()
    const review = syncReconciliation(f.db,f.store,f.backup)
    const reviewArgs = { version: 1,recovery: false,snapshot: 'a'.repeat(64),xpStep: 100 }
    const reviewId = review['review-start'](f.identity,reviewArgs).review
    let frames = 0
    for (const operations of syntheticPages(half,2 * half)) {
      measured(() => review['review-add'](f.identity,{ version: 1,review: reviewId,operations }))
      if (++frames === 2) assert.equal(review['review-start'](f.identity,reviewArgs).staged,2 * MAX_OPERATIONS)
    }
    const preview = measured(() => review['review-preview'](f.identity,{ version: 1,review: reviewId }))
    assert.equal(preview.upload,size / 2)
    assert.equal(preview.download,size / 2)
    const session = measured(() => review['review-confirm'](f.identity,{ version: 1,review: reviewId,confirmation: preview.confirmation }))
    const reviewMs = performance.now() - started
    const frame = { version: 1,generation: session.generation,session: session.session }
    let replay = true
    for (const operations of syntheticPages(half,2 * half)) {
      const input = { ...frame,operations }
      const response = measured(() => f.store.push(f.identity,input))
      assert.ok(response.receipts.every(row => row.outcome === 'applied'))
      if (replay) {
        assert.deepEqual(f.store.push(f.identity,input),response)
        replay = false
      }
    }
    const apply = syncDomain(mirror.db,mirror.backup)
    let cursor = session.cursor, pulled = 0, acknowledgmentMs = 0
    function pull() {
      const page = measured(() => f.store.pull(f.identity,{ ...frame,cursor }))
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MAX_FRAME)
      assert.ok(page.operations.length <= MAX_OPERATIONS)
      maxBatch = Math.max(maxBatch,page.operations.length)
      if (pulled === 0) assert.deepEqual(f.store.pull(f.identity,{ ...frame,cursor }),page)
      measured(() => mirror.db.transaction(() => {
        for (const row of page.operations) {
          const op = row.operation
          if (row.originDevice !== f.identity.device && !row.suppressed) {
            assert.equal(apply(owner,op,op.base > 0 ? op : null,f.identity),null)
          }
        }
      })())
      pulled += page.operations.length
      cursor = page.cursor
      const beforeAck = performance.now()
      measured(() => f.store.ack(f.identity,{ ...frame,cursor,final: !page.more }))
      acknowledgmentMs += performance.now() - beforeAck
      return page.more
    }
    while (pull()) {}
    assert.equal(pulled,size)
    const initialMs = performance.now() - started
    const change = f.db.prepare('UPDATE habits SET name=? WHERE id=?')
    const fullWriteStarted = performance.now()
    measured(() => captureTrackerWrite(f.db,f.store,f.backup,owner,() => change.run('Broad capture comparison',syntheticId(0,1))))
    const fullWriteMs = performance.now() - fullWriteStarted
    assert.equal(pull(),false)
    const incrementalStarted = performance.now()
    const beforeIncrementalQueries = queries
    measured(() => captureTrackerWrite(f.db,f.store,f.backup,owner,
      () => change.run('A small incremental edit',syntheticId(0,0)),syntheticId(0,0)))
    assert.equal(pull(),false)
    assert.equal(pulled,size + 2)
    const incrementalMs = performance.now() - incrementalStarted
    const incrementalQueries = queries - beforeIncrementalQueries
    assert.equal(mirror.db.prepare('SELECT name FROM habits WHERE id=?').get(syntheticId(0,0)).name,'A small incremental edit')
    assert.deepEqual(f.db.pragma('foreign_key_check'),[])
    assert.deepEqual(mirror.db.pragma('foreign_key_check'),[])
    assert.equal(f.store.status(f.identity,{ version: 1 }).pendingRemote,0)
    const count = table => f.db.prepare('SELECT count(*) AS n FROM ' + table).get().n
    const receipts = count('sync_receipts')
    const recoveryStarted = performance.now()
    const recoveryId = review['review-start'](f.identity,{ ...reviewArgs,recovery: true }).review
    const recoveryPreview = measured(() => review['review-preview'](f.identity,{ version: 1,review: recoveryId }))
    const recovery = measured(() => review['review-confirm'](f.identity,{ version: 1,review: recoveryId,
      confirmation: recoveryPreview.confirmation }))
    assert.throws(() => f.store.pull(f.identity,{ ...frame,cursor }),{ code: 'initial_confirmation_required' })
    const recovered = measured(() => f.store.pull(f.identity,{ ...frame,session: recovery.session,cursor: recovery.cursor }))
    assert.equal(recovered.operations.length,MAX_OPERATIONS)
    assert.equal(count('sync_receipts'),receipts)
    const recoveryMs = performance.now() - recoveryStarted
    global.gc?.()
    if (global.gc) assert.ok(process.memoryUsage().heapUsed - baseHeap < 4 * 1024 * 1024)
    const rounded = number => Math.round(number * 10) / 10
    t.diagnostic(JSON.stringify({ records: size, reviewMs: rounded(reviewMs), initialMs: rounded(initialMs),
      incrementalMs: rounded(incrementalMs), incrementalQueries, fullWriteMs: rounded(fullWriteMs),
      acknowledgmentMs: rounded(acknowledgmentMs), recoveryMs: rounded(recoveryMs),
      maxTransactionMs: rounded(maxTransactionMs), maxBatch,
      sampledPeakRssMiB: rounded(peakRss / 1048576), baselineRssMiB: rounded(baseRss / 1048576),
      peakOsRssMiB: rounded(process.resourceUsage().maxRSS / 1024),
      baselineOsPeakMiB: rounded(baseHighWater / 1024),
      retainedHeapMiB: rounded(process.memoryUsage().heapUsed / 1048576), baselineHeapMiB: rounded(baseHeap / 1048576),
      laptopSqlStatements: queries, streamRows: count('sync_stream'), receiptRows: count('sync_receipts'),
      databaseBytes: f.db.pragma('page_count',{ simple: true }) * f.db.pragma('page_size',{ simple: true }) }))
  })
}

test('phone-shaped operations persist F1 domain history and keep credentials out of the download', t => {
  const f = setup(t)
  const receipts = f.push(...records.map(row => op(row)))
  assert.ok(receipts.every(row => row.outcome === 'applied'))
  const rows = f.archive()
  assert.equal(rows.length, portable.records.length)
  for (const row of portable.records) {
    const actual = rows.find(candidate => key(candidate) === key(row))
    const expected = row.type === 'habit' ? { ...row.data, reminderTime: null, reminderDays: null } : row.data
    assert.deepEqual(actual?.data, expected)
    assert.equal(actual.origin?.platform, 'android')
  }
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM portable_metadata WHERE type='imported-completion'").get().n, 2)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM milestones').get().n, 1)
  const expectedXp = portable.records.filter(row => row.type === 'xp').reduce((sum, row) => sum + row.data.amount, 0)
  assert.equal(f.db.prepare('SELECT SUM(amount) AS xp FROM xp_events').get().xp, expectedXp)
  assert.equal(JSON.stringify(f.pull()).includes('fixture-password'), false)
  assert.deepEqual(f.db.pragma('foreign_key_check'), [])
  assert.equal(f.db.pragma('quick_check', { simple: true }), 'ok')
})

test('replica habit updates preserve laptop reminders and cannot delete surviving children', t => {
  const f = setup(t)
  const row = records.find(record => record.type === 'habit')
  const created = op(row)
  assert.equal(f.push(created)[0].outcome, 'applied')
  f.db.prepare("UPDATE habits SET reminder_time='09:30,11:30,18:00' WHERE id=?").run(created.id)
  const edited = op({ ...row, data: { ...row.data, name: 'From Android' } },
    { kind: 'update', base: 1, baseOperationId: created.operationId })
  assert.equal(f.push(edited)[0].outcome, 'applied')
  assert.equal(f.db.prepare('SELECT reminder_time FROM habits WHERE id=?').get(created.id).reminder_time, '09:30,11:30,18:00')
  const completion = portable.records.find(record => record.type === 'completion' && record.data.habit === created.id)
  assert.equal(f.push(op(completion))[0].outcome, 'applied')
  const removal = op({ type: 'delete', data: { entity: 'habit', id: created.id } },
    { base: 2, baseOperationId: edited.operationId })
  assert.equal(f.push(removal)[0].outcome, 'conflict')
  assert.equal(f.db.prepare('SELECT reason FROM sync_conflicts WHERE operation_id=?').get(removal.operationId).reason, 'dependency_conflict')
  assert.equal(f.db.prepare('SELECT name FROM habits WHERE id=?').get(created.id).name, 'From Android')
})

test('flexible schedule edits round-trip through replica and backup without changing history or local reminders', t => {
  const phone = setup(t), laptop = setup(t, false)
  const mark = records.find(row => row.type === 'completion' && row.data.xp !== null)
  const habit = records.find(row => row.type === 'habit' && row.data.id === mark.data.habit)
  const before = op(habit)
  const child = op(mark)
  assert.deepEqual(phone.push(before, child).map(row => row.outcome), ['applied', 'applied'])
  const initial = phone.store.pull(phone.identity, { ...phone.frame, cursor: phone.cursor })
  mirrorThrough(phone, laptop, phone.cursor)
  laptop.db.prepare("UPDATE habits SET reminder_time='07:00,18:00' WHERE id=?").run(before.id)

  const last = habit.data.revisions.at(-1)
  const weekly = { ...last, id: randomUUID(), from: '2098-12-29', frequency: 'weekly_count', days: 127, target: 4 }
  const monthly = { ...weekly, id: randomUUID(), from: '2099-01-11', frequency: 'monthly_count', target: 12 }
  const revisions = [...habit.data.revisions, weekly, monthly]
  const edit = op({ ...habit, data: { ...habit.data, reminderTime: null, reminderDays: null, revisions } },
    { kind: 'update', base: 1, baseOperationId: before.operationId })
  assert.equal(phone.push(edit)[0].outcome, 'applied')
  mirrorThrough(phone, laptop, initial.cursor)

  for (const replica of [phone, laptop]) {
    const rows = replica.archive()
    assert.deepEqual(rows.find(row => row.type === 'habit').data.revisions, revisions)
    assert.deepEqual(rows.find(row => row.type === 'completion').data, mark.data)
    assert.equal(replica.db.prepare('SELECT count(*) AS n FROM xp_events').get().n, 1)
  }
  assert.equal(laptop.db.prepare('SELECT reminder_time FROM habits WHERE id=?').get(before.id).reminder_time, '07:00,18:00')
  assert.deepEqual(JSON.parse(laptop.db.prepare('SELECT frequency FROM habits WHERE id=?').get(before.id).frequency),
    { type: 'monthly_count', target: 12 })
  for (const invalid of [{ ...weekly, target: 0 }, { ...weekly, target: 8 }, { ...monthly, days: 42 }]) {
    const bad = op({ ...habit, data: { ...habit.data, revisions: [...habit.data.revisions, invalid] } },
      { kind: 'update', base: 2, baseOperationId: edit.operationId })
    assert.throws(() => phone.push(bad))
  }
})

test('undo appends the original XP reversal once and prevents re-marking a deleted lifecycle ID', t => {
  const f = setup(t)
  const row = records.find(record => record.type === 'completion' && record.data.xp !== null)
  const parent = records.find(record => record.type === 'habit' && record.data.id === row.data.habit)
  const marked = op(row)
  assert.deepEqual(f.push(op(parent), marked).map(row => row.outcome), ['applied', 'applied'])
  const award = marked.ledger[0]
  const removal = op({ type: 'delete', data: { entity: 'completion', id: marked.id } }, {
    base: 1, baseOperationId: marked.operationId,
    ledger: [award, { type: 'xp', data: { ...award.data, kind: 'reverse', amount: -award.data.amount, at: stamp } }]
  })
  const receipt = f.push(removal)
  assert.equal(receipt[0].outcome, 'applied')
  assert.deepEqual(f.push(removal), receipt)
  assert.equal(f.push(op(row))[0].outcome, 'conflict')
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM completions').get().n, 0)
  assert.equal(f.db.prepare('SELECT count(*) AS n, SUM(amount) AS xp FROM xp_events').get().n, 2)
  assert.equal(f.db.prepare('SELECT SUM(amount) AS xp FROM xp_events').get().xp, 0)
  assert.equal(f.archive().find(record => record.type === 'delete').data.id, marked.id)
})

test('target versions and completion context survive F3 replay, backups and conflicting edits', t => {
  const f = setup(t), mirror = setup(t, false)
  const mark = records.find(row => row.type === 'completion' && row.data.xp !== null)
  const habit = records.find(row => row.type === 'habit' && row.data.id === mark.data.habit)
  const first = { id: randomUUID(), from: mark.data.day, name: 'Run', quantity: '1.5', unit: 'km', note: '' }
  const second = { ...first, id: randomUUID(), from: '2099-01-01', quantity: '3', note: 'Longer run' }
  const parent = op({ ...habit, data: { ...habit.data, evolution: [first] } })
  const child = op({ ...mark, data: { ...mark.data, targetVersion: first.id } })
  const upgrade = op({ ...habit, data: { ...habit.data, evolution: [first, second] } },
    { kind: 'update', base: 1, baseOperationId: parent.operationId })
  assert.deepEqual(f.push(parent,child,upgrade).map(r => r.outcome), ['applied','applied','applied'])
  assert.equal(f.push(upgrade)[0].outcome, 'applied')
  mirrorThrough(f, mirror, f.cursor)
  for (const replica of [f, mirror]) {
    assert.deepEqual(replica.archive().find(r => r.type === 'habit').data.evolution, [first, second])
    assert.equal(replica.archive().find(r => r.type === 'completion').data.targetVersion, first.id)
  }
  const replace = op(habit, { kind: 'update', base: 2, baseOperationId: upgrade.operationId })
  assert.equal(f.push(replace)[0].outcome, 'conflict')
})
