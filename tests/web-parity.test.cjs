const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const Database = require('better-sqlite3')
const { addDays } = require('../web/src/lib/dateUtils.js')
const { isHabitScheduledOn, targetProgress } = require('../web/src/lib/schedule.js')
const { createProgress, calendarPeriod } = require('../web/src/lib/progress.js')
const { summarizeDay } = require('../web/src/lib/calculations.js')
const { planReminders, reminderPermission, reminderBody, reminderLink } = require('../web/src/lib/reminders.js')
const { completionIntent, sendPending } = require('../web/src/lib/deviceStore.js')

const habit = {
  id: 'practice', userId: 'test-account', name: 'Java interview preparation', description: 'Study for an interview',
  category: 'Study', startDate: '2025-01-01', frequency: { type: 'weekly_count', target: 2 },
  reminderTime: '08:00,19:00', reminderDays: 127, points: 4, xpValue: 10,
}
const date = '2026-12-28'
const at = (day, hour, minute = 0) => new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8)), hour, minute)

test('flexible periods start Monday or on the first of the month and do not carry extra marks', () => {
  const marks = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-23', '2026-12-27', '2026-12-29']
  const week = targetProgress(habit, marks, '2026-12-27')
  assert.deepEqual(week, { start: '2026-12-21', end: '2026-12-27', period: 'week', completed: 4, target: 2,
    remaining: 0, achieved: true, daysRemaining: 1, percent: 100 })
  assert.equal(targetProgress(habit, marks, date).completed, 0)
  const monthly = { ...habit, frequency: { type: 'monthly_count', target: 10 } }
  const february = targetProgress(monthly, ['2028-01-31', '2028-02-27', '2028-02-28', '2028-03-01'], '2028-02-28')
  assert.deepEqual([february.completed, february.end, february.daysRemaining, february.remaining], [2, '2028-02-29', 2, 8])
  assert.equal(targetProgress(monthly, ['2028-02-29'], '2028-03-01').completed, 0)
})

test('analytics separates flexible sessions from fixed-day obligations and streaks', () => {
  const fixed = { ...habit, id: 'daily', frequency: { type: 'daily' }, startDate: date }
  const records = [habit, fixed].map(({ id }) => ({ habitId: id, date, pointsEarned: 4 }))
  const progress = createProgress([habit, fixed], records, date)
  const totals = progress.period(calendarPeriod(date, 'week'))
  assert.equal(totals.logged, 2)
  assert.equal(totals.completed, 2)
  assert.equal(summarizeDay([habit, fixed], records, date).completed, 1)
  assert.equal(totals.points, 8)
  assert.equal(progress.streaks.get(habit.id).current, 0)
  assert.equal(progress.streaks.get(fixed.id).current, 1)
  assert.equal(isHabitScheduledOn({ ...fixed, frequency: { type: 'weekly', days: [1] } }, date), true)
  assert.equal(isHabitScheduledOn({ ...fixed, frequency: { type: 'weekly', days: [1] } }, addDays(date, 1)), false)
})

test('reminders respect local weekday selection, multiple slots, catch-up and same-day suppression', () => {
  const plan = (now, changes = {}) => planReminders({ habits: [habit], completions: [], ...changes }, now)
  assert.equal(plan(at(date, 7)).next, at(date, 8).getTime())
  const morning = plan(at(date, 8))
  assert.equal(morning.due[0].slot, '08:00')
  assert.equal(morning.next, at(date, 19).getTime())
  assert.equal(plan(at(date, 10, 1)).due.length, 0)
  assert.equal(plan(at(date, 19, 5)).due[0].slot, '19:00')
  const mark = { habitId: habit.id, date }
  assert.equal(plan(at(date, 19), { completions: [mark] }).valid.length, 0)
  assert.equal(plan(at(date, 19), { pending: [{ ...mark, completed: true }] }).valid.length, 0)
  assert.equal(plan(at(date, 19), { habits: [{ ...habit, reminderDays: 1 << 2 }] }).due.length, 0)
  assert.equal(plan(at(date, 19), { habits: [{ ...habit, reminderTime: '20:00' }] }).valid.includes(morning.due[0].tag), false)
  assert.equal(plan(at(addDays(date, 2), 19), { completions: [mark, { ...mark, date: addDays(date, 1) }] }).valid.length, 0)
})

test('local time slots handle both DST transitions and a civil date boundary', () => {
  const script = "const { reminderDue } = require('./web/src/lib/reminders.js'); const { todayStr } = require('./web/src/lib/dateUtils.js'); console.log(JSON.stringify([new Date(reminderDue('2026-03-08','02:30')).toISOString(),new Date(reminderDue('2026-11-01','01:30')).toISOString(),todayStr(new Date('2026-12-28T04:30:00Z'))]))"
  const result = execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(result), ['2026-03-08T07:30:00.000Z', '2026-11-01T05:30:00.000Z', '2026-12-27'])
})

test('reminder copy uses exact topic cues, progress and neutral fallbacks', () => {
  const message = (name, category = 'General', description = '') => reminderBody({ name, category, description }, null, '08:00', date)
  assert.match(message('Java interview practice', 'Study'), /programming interview|technical interview/)
  assert.match(message('Read about Japanese', 'Study'), /phrase|language/)
  assert.match(message('My usual routine', 'Sports'), /training|workout/)
  assert.match(message('Skincare and notes'), /skincare/)
  assert.match(message('Walk around', 'General', 'Photography practice'), /camera|photo/)
  assert.match(message('Develop a startup'), /business|plan/)
  assert.match(message('Work through the Kotlin docs'), /technical/)
  assert.match(message('Watercolour'), /create|technique/)
  assert.match(message('Find a javaScripted nonsense'), /habit|routine/)
  const progress = targetProgress(habit, [date], addDays(date, 5))
  assert.match(reminderBody(habit, progress, '08:00', date), /1 of 2 this week. 1 remaining. This period ends tomorrow./)
  assert.equal(reminderBody(habit, { ...progress, achieved: true }, '08:00', date), null)
})

test('notification capability and action routes are account and date scoped', () => {
  assert.equal(reminderPermission({}), 'unsupported')
  assert.equal(reminderPermission({ isSecureContext: true, Notification: {}, navigator: {} }), 'unsupported')
  for (const permission of ['default', 'denied', 'granted']) {
    assert.equal(reminderPermission({ isSecureContext: true, Notification: { permission }, navigator: { serviceWorker: {} } }), permission)
  }
  const ticket = { account: 'owner & other', habitId: 'id/?', date }
  assert.equal(reminderLink(ticket, 'one-use-token'), '/?reminder=one-use-token')
  assert.equal(reminderLink(ticket, ''), '/analytics?habit=id%2F%3F&reminderAccount=owner%20%26%20other')
})

test('outbox preserves intents after transport loss and retains explicit conflict details', async () => {
  const intent = completionIntent(habit.userId, habit, date, true, null, 'UTC', 'fixture-op')
  const queued = []
  const results = []
  const settle = (...args) => queued.push(args)
  const apply = (...args) => results.push(args)
  const network = Object.assign(new Error('network'), { network: true })
  await assert.rejects(sendPending([intent], async () => { throw network }, apply, settle), network)
  assert.deepEqual(queued, [])
  await sendPending([intent], async () => { throw Object.assign(new Error('Remote change'), { status: 409 }) }, apply, settle)
  assert.deepEqual(queued, [[intent, 'Remote change']])
  await sendPending([{ ...intent, error: 'Remote change' }, intent], async () => ({ completion: 'saved' }), apply, settle)
  assert.deepEqual(results, [[intent, { completion: 'saved' }]])
})

test('server replays offline marks atomically, keeps original target and rejects stale intent or account', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'habitline-web-parity-'))
  const file = join(folder, 'tracker.sqlite')
  const child = spawn(process.execPath, ['server/index.cjs'], {
    env: { ...process.env, PORT: '0', DATA_DIR: folder, DATABASE_PATH: file, NODE_ENV: 'test' }, windowsHide: true,
  })
  let db
  t.after(async () => {
    db?.close()
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
    rmSync(folder, { recursive: true, force: true })
  })
  const origin = await Promise.race([
    once(child.stdout, 'data').then(([output]) => output.toString().match(/http:\/\/localhost:\d+/)[0].replace('localhost', '127.0.0.1')),
    once(child, 'exit').then(([code]) => { throw new Error('Server exited with code ' + code) }),
  ])
  let cookie
  async function request(path, status, method = 'GET', payload) {
    const response = await fetch(origin + '/api' + path, { method, headers: {
      'X-Habitline-Request': '1', ...(cookie && { cookie }), ...(payload && { 'Content-Type': 'application/json' }),
    }, body: payload ? JSON.stringify(payload) : undefined })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0]
    return result
  }
  const { user } = await request('/auth/signup', 201, 'POST', { email: 'offline@example.invalid', fullName: 'Offline Tester', password: 'fixture password' })
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = addDays(today, -1)
  const { habit: measured } = await request('/habits', 201, 'POST', {
    habit: { name: 'Measured habit', startDate: addDays(today, -3), xpValue: 12, points: 7, reminderTime: '08:00,19:00', reminderDays: 62 },
    initialTarget: { quantity: '100', unit: 'push-ups' },
  })
  assert.equal(measured.reminderDays, 62)
  await request('/habits/' + measured.id, 400, 'PATCH', { changes: { reminderDays: 128 } })
  const { habit: evolved } = await request('/habits/' + measured.id + '/targets', 201, 'POST', { target: {
    expectedVersion: measured.evolution[0].id, name: 'Timed work', quantity: '2.5', unit: 'minutes', from: today,
  } })
  await request('/goals', 201, 'POST', { goal: {
    title: 'Offline goal', description: '', startDate: yesterday, target: 1, habitIds: [measured.id],
  } })
  await request('/social/challenges', 201, 'POST', {
    scope: 'personal', title: 'Offline challenge', startDate: yesterday, endDate: today, target: 1, habitIds: [measured.id],
  })
  const pending = completionIntent(user.id, measured, yesterday, true, null, 'UTC', randomUUID())
  await request('/completions', 400, 'PUT', { ...pending, operation: undefined })
  await request('/completions', 400, 'PUT', { ...pending, operation: { ...pending.operation, account: 'another-account' } })
  await request('/completions', 409, 'PUT', { ...pending, operation: { ...pending.operation, targetVersion: evolved.evolution[1].id } })

  db = new Database(file)
  db.exec("CREATE TRIGGER force_test_rollback BEFORE INSERT ON completions BEGIN SELECT RAISE(ABORT, 'test rollback'); END")
  await request('/completions', 500, 'PUT', pending)
  assert.equal(db.prepare('SELECT count(*) FROM web_completion_receipts').pluck().get(), 0)
  db.exec('DROP TRIGGER force_test_rollback')
  const first = await request('/completions', 200, 'PUT', pending)
  assert.equal(first.completion.targetVersion, measured.evolution[0].id)
  assert.equal(first.completion.pointsEarned, 7)
  assert.equal(first.rewards.xp, 12)
  assert.equal(first.goals[0].completed, 1)
  assert.equal(first.personalChallenges[0].value, 1)
  assert.ok(first.achievements.some(({ kind }) => kind === 'challenge-complete'))
  const duplicate = await request('/completions', 200, 'PUT', pending)
  assert.deepEqual(duplicate.completion, first.completion)
  assert.deepEqual(duplicate.awards, [])
  assert.equal(duplicate.rewards.xp, 12)
  const undo = completionIntent(user.id, evolved, yesterday, false, first.completion, 'UTC', randomUUID())
  await request('/completions', 409, 'PUT', { ...undo, operation: { ...undo.operation, expectedId: 'a-replaced-record' } })
  assert.equal((await request('/completions', 200, 'PUT', undo)).rewards.xp, 0)
  assert.equal((await request('/completions', 200, 'PUT', pending)).completion, null)
  const snapshot = await request('/tracker', 200)
  assert.equal(snapshot.account, user.id)
  assert.equal(snapshot.habits[0].reminderDays, 62)
  assert.equal(snapshot.completions.length, 0)
})
