const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const Database = require('better-sqlite3')
const { migratePortableBackup } = require('../server/portable-migration.cjs')

function laptopStageE() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(readFileSync(join(__dirname, 'fixtures/laptop-stage-e.sql'), 'utf8'))
  db.exec(
    "INSERT INTO users VALUES ('owner','Example','owner@example.invalid','synthetic',NULL,'{}','2026-01-01T00:00:00Z');" +
    "INSERT INTO habits VALUES ('habit','owner','Test','','General',NULL,'binary','{\"type\":\"daily\"}','2026-01-01',10,'medium',NULL,0,'2026-01-01T00:00:00Z','[]',10);" +
    "INSERT INTO habits SELECT 'habit2',user_id,name,description,category,icon,type,frequency,start_date,points,priority,reminder_time,is_archived,created_at,schedule_history,xp_value FROM habits;" +
    "INSERT INTO completions VALUES ('mark','owner','habit','2026-01-02','2026-01-02T00:00:00Z',10);" +
    "INSERT INTO goals VALUES ('goal','owner','Test','',1,'2026-01-01',NULL,NULL,'2026-01-01T00:00:00Z');" +
    "INSERT INTO goal_habits VALUES ('goal','habit');" +
    "INSERT INTO habit_relationships VALUES ('link','owner','habit','habit2','Related','2026-01-01T00:00:00Z');" +
    "INSERT INTO sessions VALUES ('synthetic-hash','owner',4102444800000);"
  )
  return db
}

test('portable migration retains actual Stage E rows, indexes, keys, and unknown time compatibility', () => {
  const db = laptopStageE()
  try {
    const tables = ['completions', 'goals', 'goal_habits', 'habit_relationships', 'sessions', 'users']
    const before = tables.map((table) => db.prepare('SELECT rowid,* FROM ' + table).all())
    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all()
    migratePortableBackup(db)
    migratePortableBackup(db)
    assert.deepEqual(tables.map((table) => db.prepare('SELECT rowid,* FROM ' + table).all()), before)
    assert.ok(indexes.every(({ name }) => db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name)))
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    db.exec("INSERT INTO completions VALUES ('unknown','owner','habit','2026-01-03',NULL,3.25)")
    assert.equal(db.prepare("SELECT completed_at FROM completions WHERE id='unknown'").get().completed_at, null)
    assert.equal(db.prepare('SELECT count(*) AS n FROM xp_events').get().n, 0)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  } finally { db.close() }
})

test('interrupted portable migration restores the complete Stage E schema and data', () => {
  const db = laptopStageE()
  try {
    const schema = () => db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
    const before = schema()
    assert.throws(() => migratePortableBackup(db, (table) => {
      if (table === 'goals') throw new Error('injected interruption')
    }), /injected interruption/)
    assert.deepEqual(schema(), before)
    assert.equal(db.prepare('SELECT habit_id FROM goal_habits').get().habit_id, 'habit')
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  } finally { db.close() }
})

test('Stage E Room v1 accepts owned backup provenance without a schema change', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    const file = join(__dirname, '../android/app/schemas/com.habitline.data.TrackerDatabase/1.json')
    const schema = JSON.parse(readFileSync(file, 'utf8')).database
    for (const entity of schema.entities) {
      for (const sql of [entity.createSql, ...entity.indices.map((index) => index.createSql)]) {
        db.exec(sql.replaceAll('${TABLE_NAME}', entity.tableName))
      }
    }
    db.exec("INSERT INTO profiles VALUES ('owner','Owner','2026-01-01T00:00:00Z',NULL)")
    db.exec("INSERT INTO preferences VALUES ('entry','owner','backup/provenance/habit','{}')")
    assert.throws(() => db.exec("INSERT INTO preferences VALUES ('bad','elsewhere','backup/provenance/habit','{}')"), /FOREIGN KEY/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM preferences').get().n, 1)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
  } finally { db.close() }
})

test('Room v2 through v4 migrations preserve tracker and replica rows', () => {
  const directory = join(__dirname, '../android/app/schemas/com.habitline.data.TrackerDatabase')
  const schema = version => JSON.parse(readFileSync(join(directory, version + '.json'), 'utf8')).database.entities
  const prior = schema(1)
  const next = schema(2)
  const bounded = schema(3)
  const archive = schema(4)
  const existing = new Set(prior.map(entity => entity.tableName))
  assert.deepEqual(next.filter(entity => existing.has(entity.tableName)), prior)
  const added = next.filter(entity => !existing.has(entity.tableName))
  assert.deepEqual(added.map(entity => entity.tableName).sort(),
    ['sync_replica', 'sync_replica_heads', 'sync_replica_held', 'sync_replica_outbox'])
  const v2Tables = new Set(next.map(entity => entity.tableName))
  assert.deepEqual(bounded.filter(entity => v2Tables.has(entity.tableName)),next)
  const workspace = bounded.filter(entity => !v2Tables.has(entity.tableName))
  assert.deepEqual(workspace.map(entity => entity.tableName),['sync_projection_work'])
  const v3Tables = new Set(bounded.map(entity => entity.tableName))
  assert.deepEqual(archive.filter(entity => v3Tables.has(entity.tableName)),bounded)
  const archiveWorkspace = archive.filter(entity => !v3Tables.has(entity.tableName))
  assert.deepEqual(archiveWorkspace.map(entity => entity.tableName),['portable_work'])

  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    function create(entities) {
      for (const entity of entities) {
        for (const sql of [entity.createSql, ...entity.indices.map(index => index.createSql)]) {
          db.exec(sql.replaceAll('${TABLE_NAME}', entity.tableName))
        }
      }
    }
    create(prior)
    db.exec("INSERT INTO profiles VALUES ('owner','Owner','2026-01-01T00:00:00Z',NULL)")
    db.exec("INSERT INTO outbox VALUES ('old','owner','habit','old-habit','delete','{}','2026-01-01T00:00:00Z')")
    const outbox = db.prepare('SELECT * FROM outbox').all()
    db.transaction(() => create(added))()
    assert.deepEqual(db.prepare('SELECT * FROM outbox').all(), outbox)
    db.exec("INSERT INTO sync_replica VALUES ('owner','device','generation','session','0.abc',NULL)")
    db.exec("INSERT INTO sync_replica_outbox(profile,device,generation,session,entity,entityId,operationId,payload) VALUES ('owner','device','generation','session','habit','id','old-op','{}')")
    const pending = db.prepare('SELECT * FROM sync_replica_outbox').all()
    db.transaction(() => create(workspace))()
    db.transaction(() => create(archiveWorkspace))()
    assert.deepEqual(db.prepare('SELECT * FROM sync_replica_outbox').all(),pending)
    assert.throws(() => db.exec("INSERT INTO sync_replica_heads VALUES ('owner','device','generation','foreign-session','habit','id',1,'operation')"),
      /FOREIGN KEY/)
    assert.deepEqual(db.pragma('foreign_key_check'), [])
    assert.equal(db.pragma('quick_check', { simple: true }), 'ok')
  } finally { db.close() }
})
