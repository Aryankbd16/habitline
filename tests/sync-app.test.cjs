const assert = require('node:assert/strict')
const { test } = require('node:test')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const Database = require('better-sqlite3')
const { pack } = require('../server/portable-archive.cjs')
const { portableBackup, MIME } = require('../server/portable-backup.cjs')
const { syncStore } = require('../server/sync-store.cjs')
const { syncReconciliation } = require('../server/sync-reconciliation.cjs')
const { syncDomain } = require('../server/sync-domain.cjs')
const fixture = require('../shared/fixtures/stage-f1-portable-v1.json')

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
  async function merge() {
    const preview = await request('/backup/preview','POST',archive,backupHeaders)
    assert.equal(preview.status,200)
    const { token,canMerge } = await preview.json()
    assert.equal(canMerge,true)
    return request('/backup/apply?mode=merge','POST',archive,{ ...backupHeaders,'X-Habitline-Backup-Preview': token })
  }
  assert.equal((await merge()).status,200)
  const count = () => db.prepare('SELECT count(*) AS n FROM sync_stream WHERE account=?').get(account).n
  const beforeReplay = count()
  assert.equal((await merge()).status,200)
  assert.equal(count(),beforeReplay)
  assert.equal((await request('/backup/apply?mode=replace','POST',archive,backupHeaders)).status,409)
  assert.equal((await request('/data','DELETE')).status,409)
  const operations = store.pull(identity,{ ...frame,cursor: replica.cursor }).operations.map(row => row.operation)
  assert.ok(operations.some(op => op.entity === 'habit' && op.kind === 'update' && op.record.data.name === 'Desktop edit'))
  assert.ok(operations.some(op => op.entity === 'completion' && op.kind === 'delete' &&
    op.ledger.map(row => row.data.kind).join(',') === 'award,reverse'))
  assert.ok(operations.some(op => op.entity === 'goal'))
  assert.deepEqual(db.pragma('foreign_key_check'),[])
  assert.equal(db.pragma('quick_check',{ simple: true }),'ok')
})
