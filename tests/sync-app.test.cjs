const assert = require('node:assert/strict')
const { test } = require('node:test')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const Database = require('better-sqlite3')
const { pack, unpack } = require('../server/portable-archive.cjs')
const { portableBackup, MIME } = require('../server/portable-backup.cjs')
const { syncStore } = require('../server/sync-store.cjs')
const { syncReconciliation } = require('../server/sync-reconciliation.cjs')
const { syncDomain } = require('../server/sync-domain.cjs')
const fixture = require('../shared/fixtures/stage-f1-portable-v1.json')
const history = require('./fixtures/historical-targets.cjs')

test('the laptop app journals its actual tracker requests and backup merges and queues a sync from Settings', { timeout: 30000 }, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'habitline-f3-app-'))
  const file = join(folder,'tracker.sqlite')
  const child = spawn(process.execPath,['server/index.cjs'],{
    env: { ...process.env, PORT: '0', NODE_ENV: 'test', DATA_DIR: folder, DATABASE_PATH: file },
    windowsHide: true,
  })
  let db
  t.after(async () => {
    db?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child,'exit')
      child.kill()
      await exited
    }
    rmSync(folder,{ recursive: true,force: true })
  })
  const [stdout] = await once(child.stdout,'data')
  const origin = stdout.toString().match(/http:\/\/localhost:\d+/)[0].replace('localhost','127.0.0.1')
  let cookie
  async function request(path, method = 'GET', body, headers = {}) {
    const payload = Buffer.isBuffer(body) ? body : body === undefined ? undefined : JSON.stringify(body)
    return fetch(origin + '/api' + path,{ method,body: payload,headers: {
      'X-Habitline-Request': '1', ...(cookie ? { cookie } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers,
    } })
  }
  const signup = await request('/auth/signup','POST',{ fullName: 'Sync Tester',email: 'test@example.invalid',password: 'Fixture password 4!' })
  assert.equal(signup.status,201)
  const account = (await signup.json()).user.id
  cookie = signup.headers.get('set-cookie').split(';')[0]
  const device = randomUUID()
  const identity = { account,device,installation: randomUUID(),profile: randomUUID() }
  const habit = await request('/habits','POST',{ habit: { name: 'Before pairing' },timeZone: 'UTC' })
  assert.equal(habit.status,201)
  const id = (await habit.json()).habit.id

  db = new Database(file)
  db.pragma('foreign_keys = ON')
  db.prepare("INSERT INTO pairing_devices VALUES (?,?,?,?,?,?,?,1,2,1,NULL,NULL)")
    .run(device,account,identity.installation,identity.profile,'test-key','test','Test Phone')
  const backup = portableBackup(db)
  const store = syncStore(db,{ apply: syncDomain(db,backup) })
  const review = syncReconciliation(db,store,backup)
  const session = review['review-start'](identity,{ version: 1,recovery: false,snapshot: 'a'.repeat(64),xpStep: 100 }).review
  const preview = review['review-preview'](identity,{ version: 1,review: session })
  assert.equal(preview.download,1)
  const replica = review['review-confirm'](identity,{ version: 1,review: session,confirmation: preview.confirmation })
  const frame = { version: 1,generation: replica.generation,session: replica.session }
  const queue = await request('/sync/' + device,'POST')
  assert.equal(queue.status,202)
  assert.equal((await queue.json()).devices[0].pending,1)
  assert.equal(store.requested(identity,{ version: 1 }).requested,true)
  assert.equal((await request('/sync/' + randomUUID(),'POST')).status,403)

  const edited = await request('/habits/' + id,'PATCH',{ changes: { name: 'Desktop edit' },timeZone: 'UTC' })
  assert.equal(edited.status,200)
  const date = new Date().toISOString().slice(0,10)
  assert.equal((await request('/completions','PUT',{ habitId: id,date,completed: true,timeZone: 'UTC' })).status,200)
  assert.equal((await request('/completions','PUT',{ habitId: id,date,completed: false,timeZone: 'UTC' })).status,200)

  const archive = pack(fixture.source,fixture.records)
  const backupHeaders = { 'Content-Type': MIME }
  async function merge(bytes = archive) {
    const preview = await request('/backup/preview','POST',bytes,backupHeaders)
    assert.equal(preview.status,200)
    const { token,canMerge } = await preview.json()
    assert.equal(canMerge,true)
    return request('/backup/apply?mode=merge','POST',bytes,{ ...backupHeaders,'X-Habitline-Backup-Preview': token })
  }
  assert.equal((await merge()).status,200)
  const count = () => db.prepare('SELECT count(*) AS n FROM sync_stream WHERE account=?').get(account).n
  const beforeReplay = count()
  assert.equal((await merge()).status,200)
  assert.equal(count(),beforeReplay)
  assert.equal((await merge(history.archive())).status,200)
  const historicalHabit = '/habits/' + history.habitId
  const targets = historicalHabit + '/targets'
  const getHabit = async () => (await (await request('/habits')).json()).habits.find(row => row.id === history.habitId)
  const getCompletions = async () => (await (await request('/completions')).json()).completions.filter(row => row.habitId === history.habitId)
  const older = await getCompletions()
  assert.deepEqual(older.map(row => [row.date, row.targetVersion]), history.dates)
  assert.ok(!Object.hasOwn(older[0], 'targetVersion'))
  assert.deepEqual((await getHabit()).evolution, history.versions)
  const addTarget = (changes) => request(targets,'POST',{ timeZone: 'UTC', target: {
    from: date, expectedVersion: history.versions[1].id, name: 'Timed strength training', quantity: '2.5', unit: 'minutes', ...changes,
  } })
  assert.equal((await addTarget({ expectedVersion: history.versions[0].id })).status,409)
  assert.equal((await addTarget({ from: '2025-12-27' })).status,400)
  const append = await addTarget()
  assert.equal(append.status,201)
  const newTarget = (await append.json()).habit.evolution.at(-1)
  assert.equal((await request(historicalHabit,'PATCH',{ changes: { name: 'Renamed strength work' },timeZone: 'UTC' })).status,200)
  assert.deepEqual((await getHabit()).evolution, [...history.versions, newTarget])
  assert.deepEqual((await getHabit()).frequency, { type: 'weekly_count', target: 4 })
  const mark = () => request('/completions','PUT',{ habitId: history.habitId,date,completed: true,timeZone: 'UTC' })
  const marked = await mark()
  assert.equal(marked.status,200)
  const completion = (await marked.json()).completion
  assert.equal(completion.targetVersion, newTarget.id)
  assert.deepEqual((await (await mark()).json()).completion, completion)
  assert.deepEqual(await getCompletions(), [...older, completion])
  const exported = unpack(Buffer.from(await (await request('/backup/export')).arrayBuffer())).records
  assert.deepEqual(exported.find(row => row.data.id === history.habitId).data.evolution, [...history.versions, newTarget])
  assert.equal(exported.find(row => row.type === 'completion' && row.data.id === completion.id).data.targetVersion, newTarget.id)

  const initial = await request('/habits','POST',{ timeZone: 'UTC', habit: { name: 'Read', startDate: '2025-12-15' }, initialTarget: { quantity: '25', unit: 'pages' } })
  assert.equal(initial.status,201)
  const reading = (await initial.json()).habit
  assert.equal(reading.evolution[0].quantity, '25')
  const markReading = () => request('/completions','PUT',{ habitId: reading.id,date,completed: true,timeZone: 'UTC' })
  const beforeRejectedMark = count()
  db.exec(`CREATE TRIGGER reject_test_target BEFORE INSERT ON portable_metadata
    WHEN NEW.type = 'completion-target'
    BEGIN SELECT RAISE(ABORT, 'test target write failure'); END`)
  try {
    assert.equal((await markReading()).status,500)
    assert.equal(db.prepare('SELECT count(*) FROM completions WHERE habit_id=?').pluck().get(reading.id),0)
    assert.equal(count(),beforeRejectedMark)
  } finally {
    db.exec('DROP TRIGGER reject_test_target')
  }
  const read = await markReading()
  assert.equal((await read.json()).completion.targetVersion, reading.evolution[0].id)
  const rewrite = await request('/habits/' + reading.id + '/targets','POST',{ timeZone: 'UTC', target: {
    from: date, expectedVersion: reading.evolution[0].id, name: 'Read', quantity: '50', unit: 'pages',
  } })
  assert.equal(rewrite.status,400)
  assert.match((await rewrite.json()).error,/after the last completion/)
  assert.equal((await request('/backup/apply?mode=replace','POST',archive,backupHeaders)).status,409)
  assert.equal((await request('/data','DELETE')).status,409)
  const operations = []
  let page = { cursor: replica.cursor, more: true }
  while (page.more) {
    page = store.pull(identity,{ ...frame,cursor: page.cursor })
    operations.push(...page.operations.map(row => row.operation))
  }
  assert.ok(operations.some(op => op.entity === 'habit' && op.kind === 'update' && op.record.data.name === 'Desktop edit'))
  assert.ok(operations.some(op => op.entity === 'completion' && op.kind === 'delete' &&
    op.ledger.map(row => row.data.kind).join(',') === 'award,reverse'))
  assert.ok(operations.some(op => op.entity === 'goal'))
  assert.ok(operations.some(op => op.entity === 'habit' && op.id === history.habitId && op.kind === 'update' &&
    op.record.data.evolution.at(-1).id === newTarget.id))
  assert.ok(operations.some(op => op.entity === 'completion' && op.id === completion.id && op.record.data.targetVersion === newTarget.id))
  const beforeEdit = operations.find(op => op.entity === 'habit' && op.id === id && op.kind === 'create')
  const phoneEdit = {
    ...beforeEdit, operationId: randomUUID(), kind: 'update', base: 1, baseOperationId: beforeEdit.operationId,
    record: { ...beforeEdit.record, data: { ...beforeEdit.record.data, name: 'Phone edit' } },
  }
  assert.equal(store.push(identity, { ...frame, operations: [phoneEdit] }).receipts[0].outcome, 'conflict')
  const conflictsPath = '/sync/' + device + '/conflicts'
  const reviewResponse = await request(conflictsPath)
  assert.equal(reviewResponse.status, 200)
  const { conflict } = await reviewResponse.json()
  assert.equal(conflict.candidate.record.data.name, 'Phone edit')
  assert.equal(conflict.authority.operation.record.data.name, 'Desktop edit')
  assert.equal(conflict.resolvable, true)
  assert.equal((await request(conflictsPath + '?offset=-1')).status, 400)
  assert.equal((await request('/sync/' + randomUUID() + '/conflicts')).status, 403)
  assert.deepEqual(db.pragma('foreign_key_check'),[])
  assert.equal(db.pragma('quick_check',{ simple: true }),'ok')
})
