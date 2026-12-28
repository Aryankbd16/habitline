const test = require('node:test')
const assert = require('node:assert/strict')
const fixture = require('../shared/fixtures/android-schedules-v1.json')
const { currentStreak, longestStreak, summarizeDay } = require('../web/src/lib/calculations.js')
const { frequencyProgress, isHabitScheduledOn } = require('../web/src/lib/schedule.js')

test('Android fixture agrees with the Phase 2–4 schedule and streak rules', () => {
  const versions = fixture.schedules.map(row => ({
    isArchived: row.archived, startDate: fixture.schedules[0].effectiveFrom,
    frequency: { type: 'weekly', days: row.days }, points: row.points,
  }))
  for (const { day, scheduled, streak } of fixture.cases) {
    const index = fixture.schedules.findLastIndex(row => row.effectiveFrom <= day)
    const habit = { ...versions[index], scheduleHistory: versions.slice(0, index).map((row, i) => ({
      ...row, until: fixture.schedules[i + 1].effectiveFrom,
    })) }
    assert.equal(isHabitScheduledOn(habit, day), scheduled, day)
    assert.equal(currentStreak(habit, new Set(fixture.dates.filter(date => date <= day)), day), streak, day)
  }
  for (const { utc, zone, day } of fixture.zonedDates) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(utc))
    const date = Object.fromEntries(parts.map(part => [part.type, part.value]))
    assert.equal([date.year, date.month, date.day].join('-'), day)
  }
})

test('laptop counts synced flexible sessions without treating them as daily missed obligations', () => {
  const habit = { id: 'reading', startDate: '2023-12-20', points: 5,
    frequency: { type: 'monthly_count', target: 12 },
    scheduleHistory: [{ until: '2024-02-01', startDate: '2023-12-20', frequency: { type: 'weekly_count', target: 4 } }] }
  const dates = ['2023-12-24', '2023-12-25', '2023-12-25', '2023-12-26', '2024-01-01', '2024-02-29']
  assert.equal(frequencyProgress(habit, dates, '2023-12-31'), '2 of 4 this week')
  assert.equal(frequencyProgress(habit, dates, '2024-01-01'), '1 of 4 this week')
  assert.equal(frequencyProgress(habit, dates, '2024-02-29'), '1 of 12 this month')
  assert.equal(frequencyProgress(habit, dates, '2024-03-01'), '0 of 12 this month')
  assert.equal(isHabitScheduledOn(habit, '2024-03-01'), true)
  assert.equal(currentStreak(habit, new Set(dates), '2024-02-29'), 0)
  assert.equal(longestStreak(habit, dates), 0)
  const mark = { habitId: habit.id, date: '2024-02-29', pointsEarned: 5 }
  const summary = summarizeDay([habit], [mark], mark.date)
  assert.equal(summary.scheduled.length, 0)
  assert.equal(summary.earned, 5)
  assert.deepEqual(summary.done, [mark])
})
