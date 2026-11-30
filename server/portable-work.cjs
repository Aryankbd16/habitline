const { randomUUID } = require('node:crypto')
const { LIMIT, MAX_LINE, TYPES, key, logicalKey, validateRecords, fail, zip } = require('./portable-archive.cjs')

const workspaces = new WeakMap()
const PAGE = 16
const zipOverhead = zip([Buffer.alloc(0),Buffer.alloc(0)]).length

function portableWorkspace(db) {
  if (workspaces.has(db)) return workspaces.get(db)
  db.pragma('temp_store = FILE')
  db.exec(`
    CREATE TEMP TABLE portable_work (
      slot TEXT NOT NULL, key TEXT NOT NULL, occurrence TEXT NOT NULL, type TEXT NOT NULL,
      payload TEXT NOT NULL, ordinal INTEGER NOT NULL, addition INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(slot,key)
    ) WITHOUT ROWID;
    CREATE INDEX temp.portable_work_occurrence ON portable_work(slot,occurrence,key);
    CREATE INDEX temp.portable_work_type ON portable_work(slot,type,ordinal);
    CREATE TEMP TABLE portable_work_revision(slot TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(slot,id)) WITHOUT ROWID;
    CREATE TEMP TABLE portable_work_omitted(slot TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(slot,id)) WITHOUT ROWID;
  `)
  db.pragma('temp.cache_size = -2048')
  const put = db.prepare('INSERT OR IGNORE INTO portable_work(slot,key,occurrence,type,payload,ordinal) VALUES(?,?,?,?,?,?)')
  const putRevision = db.prepare('INSERT OR IGNORE INTO portable_work_revision VALUES(?,?)')
  const putOmitted = db.prepare('INSERT INTO portable_work_omitted VALUES(?,?)')
  const omitted = db.prepare('SELECT 1 FROM portable_work_omitted WHERE slot=? AND id=?')
  const omissions = db.prepare('SELECT id FROM portable_work_omitted WHERE slot=? ORDER BY id')
  const byKey = db.prepare('SELECT payload FROM portable_work WHERE slot=? AND key=?')
  const byOccurrence = db.prepare('SELECT payload FROM portable_work WHERE slot=? AND occurrence=? ORDER BY key DESC LIMIT 1')
  const duplicate = db.prepare('SELECT 1 FROM portable_work WHERE slot=? AND occurrence=? AND key<>? LIMIT 1')
  const list = db.prepare('SELECT key,payload FROM portable_work WHERE slot=? AND key>? ORDER BY key LIMIT ?')
  const typed = db.prepare('SELECT ordinal,payload FROM portable_work WHERE slot=? AND type=? AND ordinal>? AND addition>=? ORDER BY ordinal LIMIT ?')
  const mark = db.prepare('UPDATE portable_work SET addition=1 WHERE slot=? AND key=?')
  const removes = db.prepare(`SELECT count(*) AS n FROM portable_work a WHERE a.slot=? AND a.type NOT IN ('delete','milestone')
    AND NOT EXISTS(SELECT 1 FROM portable_work b WHERE b.slot=? AND b.key=a.key)`)
  const clean = ['portable_work','portable_work_revision','portable_work_omitted'].map(name => db.prepare(`DELETE FROM ${name} WHERE slot=?`))

  const parse = row => row && JSON.parse(row.payload)
  const get = (slot,id) => parse(byKey.get(slot,id))
  function stage(slot,row,ordinal = 0) {
    const payload = JSON.stringify(row)
    if (Buffer.byteLength(payload) > MAX_LINE) fail('This backup exceeds the archive record or size limit.')
    if (!put.run(slot,key(row),logicalKey(row),row.type,payload,ordinal).changes) fail('Duplicate backup record or occurrence.')
  }
  function* rows(slot, type, additions = false) {
    let after = type ? -1 : ''
    for (;;) {
      const page = type ? typed.all(slot,type,after,Number(additions),PAGE) : list.all(slot,after,PAGE)
      if (!page.length) return
      for (const entry of page) yield parse(entry)
      after = type ? page.at(-1).ordinal : page.at(-1).key
    }
  }
  function validate(slot, source, checkWire = false) {
    let bytes = 0
    const counts = Object.fromEntries(TYPES.map(type => [type,0]))
    validateRecords(() => rows(slot), {
      add(row) {
        if (checkWire) {
          const size = Buffer.byteLength(JSON.stringify(row)) + 1
          bytes += size
          if (size > MAX_LINE || bytes > LIMIT) fail('This backup exceeds the archive record or size limit.')
          counts[row.type]++
        }
        return !duplicate.get(slot,logicalKey(row),key(row))
      },
      revision: id => !!putRevision.run(slot,id).changes,
      get: id => get(slot,id)?.data
    })
    if (checkWire) {
      const manifest = { format: 'habitline-backup',version: 1,source,exportedAt: new Date().toISOString(),
        records: counts,bytes,sha256: '0'.repeat(64) }
      if (bytes + Buffer.byteLength(JSON.stringify(manifest)) + zipOverhead > LIMIT) fail('This backup exceeds the 8 MiB archive limit.')
    }
  }
  function withSlots(count, action) {
    const slots = Array.from({ length: count },() => randomUUID())
    try { return action(...slots) } finally {
      for (const slot of slots) for (const remove of clean) remove.run(slot)
    }
  }
  const work = { withSlots,stage,rows,validate,get,
    find: (slot,row) => get(slot,key(row)) ?? parse(byOccurrence.get(slot,logicalKey(row))),
    add: (slot,row) => mark.run(slot,key(row)),
    removes: (live,incoming) => removes.get(live,incoming).n,
    omit: (slot,id) => putOmitted.run(slot,id),
    omitted: (slot,id) => !!omitted.get(slot,id),
    omissions: slot => omissions.iterate(slot)
  }
  workspaces.set(db,work)
  return work
}

module.exports = { portableWorkspace }
