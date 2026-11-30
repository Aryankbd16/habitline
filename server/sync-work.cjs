const { createHash, randomUUID } = require('node:crypto')
const { logicalKey, normalized } = require('./portable-archive.cjs')
const { operation } = require('./sync-protocol.cjs')

const PROJECTION_PAGE = 16
const validation = { operationId: '00000000-0000-4000-8000-000000000000', base: 0, baseOperationId: null, schema: 1 }
const stores = new WeakMap()

function syncWork(db) {
  if (stores.has(db)) return stores.get(db)
  // Keep the sort and comparison workspace out of JavaScript and out of the
  // tracker WAL. A connection close discards the workspace after a crash.
  db.pragma('temp_store = FILE')
  db.exec(`
    CREATE TEMP TABLE sync_projection_work (
      slot TEXT NOT NULL, key TEXT NOT NULL, rank INTEGER NOT NULL,
      payload TEXT, logical TEXT, archived INTEGER NOT NULL, deleted INTEGER NOT NULL,
      PRIMARY KEY(slot,key)
    ) WITHOUT ROWID;
    CREATE INDEX temp.sync_projection_order ON sync_projection_work(slot,rank,key);
    CREATE INDEX temp.sync_projection_logical ON sync_projection_work(slot,logical);
  `)
  db.pragma('temp.cache_size = -2048')
  const insert = db.prepare('INSERT INTO sync_projection_work VALUES (?,?,?,?,?,?,?)')
  const row = db.prepare('SELECT payload FROM sync_projection_work WHERE slot=? AND key=?')
  const hasLogical = db.prepare('SELECT 1 FROM sync_projection_work WHERE slot=? AND logical=? LIMIT 1')
  const stats = db.prepare(`
    SELECT count(payload) AS count, count(*)-count(payload) AS unsupported,
      coalesce(sum(archived),0) AS archived, coalesce(sum(deleted),0) AS tombstones
    FROM sync_projection_work WHERE slot=?
  `)
  const badKeys = db.prepare('SELECT key FROM sync_projection_work WHERE slot=? AND payload IS NULL ORDER BY key LIMIT 10')
  const remove = db.prepare('DELETE FROM sync_projection_work WHERE slot=?')
  const ordered = db.prepare('SELECT key,rank,payload FROM sync_projection_work WHERE slot=? AND (rank,key)>(?,?) ORDER BY rank,key LIMIT ?')
  const removed = db.prepare(`
    SELECT a.key,a.payload FROM sync_projection_work a
    WHERE a.slot=? AND a.rank=? AND a.key>? AND a.payload IS NOT NULL AND a.deleted=0
      AND NOT EXISTS(SELECT 1 FROM sync_projection_work b WHERE b.slot=? AND b.key=a.key)
    ORDER BY a.key LIMIT ?
  `)
  function snapshot(backup, account) {
    const slot = randomUUID()
    try {
      for (const { entity,id,unit } of backup.replicaCandidates(account)) {
        const payload = checked(unit, parent => !!row.get(slot,'habit/' + parent)?.payload)
        const archived = !!payload && isArchived(unit)
        const deleted = !!payload && !unit.record
        insert.run(slot,entity + '/' + id,entity === 'habit' ? deleted ? 2 : 0 : 1,
          payload, payload && unit.record ? logicalKey(unit.record) : null, Number(archived), Number(deleted))
      }
      return slot
    } catch (error) {
      remove.run(slot)
      throw error
    }
  }
  function* rows(slot) {
    let rank = -1, key = ''
    for (;;) {
      const page = ordered.all(slot,rank,key,PROJECTION_PAGE)
      if (!page.length) return
      for (const item of page) yield item
      ;({ rank,key } = page.at(-1))
    }
  }
  function* changes(before, after) {
    // Put live parents first. Compare children next, including synthetic child
    // tombstones from cascades. Emit parent tombstones last.
    const iterator = rows(after)[Symbol.iterator]()
    let next = iterator.next()
    for (let rank = 0; rank <= 2; rank++) {
      while (!next.done && next.value.rank === rank) {
        const item = next.value
        const previous = before ? row.get(before,item.key)?.payload : null
        if (item.payload && item.payload !== previous) {
          const unit = JSON.parse(item.payload)
          const prior = previous ? JSON.parse(previous) : null
          const kind = !unit.record ? 'delete' : !prior?.record ? 'create' :
            isArchived(prior) === isArchived(unit) ? 'update' : isArchived(unit) ? 'archive' : 'restore'
          yield { ...unit,kind }
        }
        next = iterator.next()
      }
      if (!before || rank === 0) continue
      let key = ''
      for (;;) {
        const missing = removed.all(before,rank === 2 ? 0 : 1,key,after,PROJECTION_PAGE)
        if (!missing.length) break
        for (const item of missing) {
          const { entity,id } = JSON.parse(item.payload)
          if (entity !== 'milestone') yield { entity,id,kind: 'delete',record: null,ledger: [] }
        }
        key = missing.at(-1).key
      }
    }
  }
  const store = {
    snapshot, changes,
    dispose: slot => remove.run(slot),
    get: (slot,key) => row.get(slot,key),
    hasLogical: (slot,key) => !!hasLogical.get(slot,key),
    stats: slot => stats.get(slot),
    badKeys: slot => badKeys.all(slot).map(item => item.key),
    fingerprint(slot) {
      const digest = createHash('sha256')
      for (const item of rows(slot)) digest.update(JSON.stringify([item.key,item.payload]) + '\n')
      return digest.digest('hex')
    }
  }
  stores.set(db,store)
  return store
}

function isArchived(unit) {
  return unit.entity === 'habit' ? unit.record?.data.revisions.at(-1).archived === true : !!unit.record?.data.archivedOn
}

function checked(unit, hasHabit) {
  if (!unit) return null
  const data = unit.record?.data
  const parents = !data ? [] : unit.entity === 'completion' ? [data.habit] : unit.entity === 'link' ?
    [data.first,data.second] : data.habits ?? []
  if (parents.some(parent => !hasHabit(parent))) return null
  try {
    operation({ ...validation,...unit,at: unit.at ?? '2000-01-01T00:00:00Z',kind: unit.record ? 'create' : 'delete' })
    return JSON.stringify(normalized(unit))
  } catch { return null }
}

module.exports = { syncWork, isArchived, PROJECTION_PAGE }
