const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const Database = require('better-sqlite3')
const { batch, operation } = require('../server/sync-protocol.cjs')
const { syncStore } = require('../server/sync-store.cjs')

const stamp = '2026-11-30T12:00:00.000Z'
const revision = { id: randomUUID(), from: null, start: '2026-11-01', days: 127, frequency: 'daily', points: 5, archived: false }
function habit(overrides = {}) {
  return { id: randomUUID(), name: 'Exercise', category: 'Health', description: '', icon: null, priority: 'low',
    difficulty: null, habitType: 'binary', createdAt: stamp, updatedAt: null, reward: 10,
    reminderTime: null, reminderDays: null, revisions: [{ ...revision, id: randomUUID() }], ...overrides }
}
function mutation(data, options = {}) {
  return { operationId: randomUUID(), entity: 'habit', id: data.id, kind: 'create', base: 0, baseOperationId: null,
    at: stamp, schema: 1, record: { type: 'habit', data }, ledger: [], ...options }
}

function fixture(t, adapter) {
  const folder = mkdtempSync(join(tmpdir(), 'habitline-f3-'))
  const file = join(folder, 'test.sqlite')
  const phone = { account: randomUUID(), device: randomUUID() }
  const other = { account: randomUUID(), device: randomUUID() }
  let db
  let store
  let failOn = null
  function open() {
    db = new Database(file)
    db.pragma('foreign_keys = ON')
    db.exec(`
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pairing_devices(id TEXT PRIMARY KEY, account TEXT REFERENCES users(id), paired INTEGER, revoked INTEGER);
      CREATE TABLE IF NOT EXISTS tracker(account TEXT REFERENCES users(id), id TEXT, name TEXT, PRIMARY KEY(account,id))
    `)
    store = syncStore(db, { clock: () => Date.parse(stamp), apply(account, op) {
      if (op.kind === 'delete') db.prepare('DELETE FROM tracker WHERE account=? AND id=?').run(account, op.id)
      else db.prepare('INSERT OR REPLACE INTO tracker VALUES (?,?,?)').run(account, op.id, op.record.data.name)
      if (op.id === failOn) throw new Error('simulated disk failure')
      return adapter ? adapter(op) : null
    } })
  }
  open()
  t.after(() => {
    if (db.open) db.close()
    rmSync(folder, { recursive: true, force: true })
  })
  for (const { account, device } of [phone, other]) {
    db.prepare('INSERT INTO users VALUES (?)').run(account)
    db.prepare('INSERT INTO pairing_devices VALUES (?,?,1,NULL)').run(device, account)
  }
  const status = db.transaction(() => store.openConfirmed(phone))()
  const otherStatus = db.transaction(() => store.openConfirmed(other))()
  const envelope = { version: 1, generation: status.generation, session: status.session }
  return {
    phone, other, status, otherStatus, envelope,
    push: (...operations) => store.push(phone, { ...envelope, operations }),
    pull: cursor => store.pull(phone, { ...envelope, cursor }),
    ack: (cursor, final = true) => store.ack(phone, { ...envelope, cursor, final }),
    local(data, kind = 'create') {
      return db.transaction(() => {
        if (kind === 'delete') db.prepare('DELETE FROM tracker WHERE account=? AND id=?').run(phone.account, data.id)
        else db.prepare('INSERT OR REPLACE INTO tracker VALUES (?,?,?)').run(phone.account, data.id, data.name)
        return store.recordLocal(phone.account, { entity: 'habit', id: data.id, kind,
          record: kind === 'delete' ? null : { type: 'habit', data }, ledger: [] })
      })()
    },
    restart() { db.close(); open() },
    crashOn(id) { failOn = id },
    get db() { return db },
    get store() { return store }
  }
}

test('strict protocol rejects unsupported and malformed mutations', () => {
  const data = habit()
  const good = mutation(data)
  assert.equal(operation(good).digest, operation(Object.fromEntries(Object.entries(good).reverse())).digest)
  for (const [change, code] of [
    [{ schema: 2 }, 'unsupported_payload_schema'],
    [{ createdAt: stamp }, 'invalid_operation'],
    [{ entity: 'settings' }, 'invalid_operation'],
    [{ kind: 'purge' }, 'invalid_operation'],
    [{ operationId: 'not-a-uuid' }, 'invalid_operation'],
    [{ at: '2026-02-30T00:00:00Z' }, 'invalid_operation'],
    [{ base: 1 }, 'invalid_operation'],
    [{ id: randomUUID() }, 'entity_identity_mismatch'],
    [{ kind: 'archive' }, 'invalid_archive_operation'],
    [{ kind: 'delete' }, 'invalid_operation'],
    [{ record: { type: 'habit', data: { ...data, reminderTime: '10:00' } } }, 'invalid_schedule']
  ]) assert.throws(() => operation({ ...good, ...change }), { code })
  assert.throws(() => batch([good, good]), { code: 'duplicate_operation_id' })
  assert.throws(() => batch(Array.from({ length: 17 }, () => good)), { code: 'invalid_batch_size' })
})

test('real SQLite commits operation and receipt together and replays after restart', t => {
  const f = fixture(t)
  const first = mutation(habit())
  assert.throws(() => f.store.push(f.phone, { ...f.envelope, version: 2, operations: [first] }),
    { code: 'unsupported_sync_version' })
  const initial = f.push(first)
  assert.equal(initial.receipts[0].outcome, 'applied')
  f.restart()
  assert.deepEqual(f.push(first), initial)
  assert.throws(() => f.push({ ...first, record: { type: 'habit', data: { ...first.record.data, name: 'Other' } } }),
    { code: 'operation_id_reused' })
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tracker').get().count, 1)
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM sync_stream').get().count, 1)
  assert.deepEqual(f.db.pragma('foreign_key_check'), [])
  assert.equal(f.db.pragma('quick_check', { simple: true }), 'ok')
})

test('failure rolls back the entire upload batch and supports retry', t => {
  const f = fixture(t)
  const first = mutation(habit())
  const next = mutation(habit({ name: 'Read' }))
  f.crashOn(next.id)
  assert.throws(() => f.push(first, next), /simulated disk failure/)
  for (const table of ['tracker', 'sync_stream', 'sync_receipts']) {
    assert.equal(f.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count, 0)
  }
  f.crashOn(null)
  assert.deepEqual(f.push(first, next).receipts.map(receipt => receipt.outcome), ['applied', 'applied'])
})

test('stale edits and deletions preserve a durable conflict without resurrection', t => {
  const f = fixture(t)
  const data = habit()
  f.local(data)
  const initial = f.pull(f.status.cursor).operations[0]
  f.local({ ...data, name: 'Laptop edit' }, 'update')
  const first = mutation({ ...data, name: 'Phone edit' }, {
    kind: 'update', base: initial.revision, baseOperationId: initial.operation.operationId
  })
  assert.equal(f.push(first).receipts[0].outcome, 'conflict')
  f.local(data, 'delete')
  const second = mutation({ ...data, name: 'Phone edit two' }, {
    kind: 'update', base: first.base + 1, baseOperationId: first.operationId
  })
  const rejected = f.push(second)
  f.restart()
  assert.deepEqual(f.push(second), rejected)
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tracker').get().count, 0)
  const conflicts = f.db.prepare('SELECT reason,candidate FROM sync_conflicts ORDER BY rowid').all()
  assert.deepEqual(conflicts.map(row => row.reason), ['stale_base', 'deleted'])
  assert.deepEqual(conflicts.map(row => JSON.parse(row.candidate).record.data.name), ['Phone edit', 'Phone edit two'])
  assert.deepEqual(f.pull(f.status.cursor).operations.map(row => row.operation.kind), ['create', 'update', 'delete'])
  assert.deepEqual(f.pull(f.status.cursor).operations.map(row => row.suppressed === true), [true, true, false])
})

test('domain conflicts roll back provisional writes and save stable receipts', t => {
  const f = fixture(t, op => op.record.data.name === 'Conflict' ? 'dependency_conflict' : null)
  const accepted = mutation(habit())
  const rejected = mutation(habit({ name: 'Conflict' }))
  const result = f.push(accepted, rejected)
  assert.deepEqual(result.receipts.map(row => row.outcome), ['applied', 'conflict'])
  assert.deepEqual(f.push(rejected).receipts, result.receipts.slice(1))
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM tracker').get().count, 1)
})

test('ordered pages replay until acknowledgment and survive server restart', t => {
  const f = fixture(t)
  for (let i = 0; i < 19; i++) f.local(habit({ name: 'Habit ' + i }))
  const first = f.pull(f.status.cursor)
  assert.equal(first.operations.length, 16)
  assert.equal(first.more, true)
  assert.deepEqual(f.pull(f.status.cursor), first)
  assert.equal(f.ack(first.cursor).lastSuccessAt, null)
  f.restart()
  assert.throws(() => f.pull(f.status.cursor), { code: 'stale_cursor' })
  const second = f.pull(first.cursor)
  assert.equal(second.operations.length, 3)
  assert.equal(second.more, false)
  assert.equal(f.ack(second.cursor).lastSuccessAt, stamp)
  assert.equal(f.ack(second.cursor).cursor, second.cursor)
})

test('scope rejects cross-account and forged cursors, changed generations, and revoked devices', t => {
  const f = fixture(t)
  f.local(habit())
  const first = f.pull(f.status.cursor)
  assert.throws(() => f.store.pull(f.other, { ...f.envelope, session: f.otherStatus.session, cursor: first.cursor }),
    { code: 'invalid_cursor' })
  assert.throws(() => f.pull('0.' + 'A'.repeat(43)), { code: 'invalid_cursor' })
  assert.throws(() => f.store.pull(f.phone, { ...f.envelope, generation: randomUUID(), cursor: first.cursor }),
    { code: 'sync_generation_changed' })
  const accepted = mutation(habit())
  f.push(accepted)
  f.db.prepare('UPDATE pairing_devices SET revoked=2 WHERE id=?').run(f.phone.device)
  assert.throws(() => f.pull(first.cursor), { code: 'device_unavailable' })
  assert.throws(() => f.push(accepted), { code: 'device_unavailable' })
})
