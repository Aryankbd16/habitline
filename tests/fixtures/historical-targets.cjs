const { pack } = require('../../server/portable-archive.cjs')
const fixture = require('../../shared/fixtures/stage-f1-portable-v1.json')

const habitId = 'fixture-push-ups'
const versions = [
  { id: 'target-100', from: '2025-12-16', name: 'Push-ups', quantity: '100', unit: 'push-ups', note: '' },
  { id: 'target-150', from: '2025-12-27', name: 'Strength training', quantity: '150', unit: 'push-ups', note: '' },
]
const dates = [
  ['2025-12-15', undefined],
  ['2025-12-16', versions[0].id],
  ['2025-12-18', versions[0].id],
  ['2025-12-20', undefined],
  ['2025-12-25', versions[0].id],
  ['2025-12-27', versions[1].id],
]
const records = [
  { type: 'habit', data: {
    ...fixture.records[0].data, id: habitId, name: versions.at(-1).name, icon: '💪', category: 'Fitness',
    createdAt: '2025-12-15T12:00:00Z', reminderTime: null, reminderDays: null, evolution: versions,
    revisions: [{ id: 'fixture-schedule', from: '2025-12-15', start: '2025-12-15', days: 127,
      frequency: 'weekly_count', target: 4, points: 3, archived: false }],
  } },
  ...dates.map(([day, targetVersion], index) => ({ type: 'completion', data: {
    id: 'fixture-mark-' + index, habit: habitId, day, at: day + 'T12:00:00Z', points: 3, xp: null,
    ...(targetVersion && { targetVersion }),
  } })),
]

module.exports = { habitId, versions, dates, archive: () => pack(fixture.source, records, fixture.exportedAt) }
