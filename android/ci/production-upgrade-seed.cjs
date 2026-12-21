const fs = require('node:fs')
const { pack } = require('../../server/portable-archive.cjs')

// Code 9 stores schedule revisions and historical points but has no target-version field.
const habit = 'upgrade-history'
const history = [
  { day: '2021-04-02', from: '2021-04-01', points: 3 },
  { day: '2021-05-02', from: '2021-05-01', points: 7 },
]
const at = day => day + 'T12:00:00.000Z'
const rows = [{
  type: 'habit',
  data: {
    id: habit, name: 'UpgradeHistory', description: 'Production upgrade fixture',
    category: 'General', icon: '⭐', priority: 'medium', difficulty: null,
    habitType: null, createdAt: at(history[0].from), updatedAt: at(history[1].from),
    reward: 10, reminderTime: '07:13,18:47', reminderDays: 42,
    revisions: history.map(({ from, points }, index) => ({
      id: 'upgrade-schedule-' + index, from, start: history[0].from, days: 127,
      frequency: 'daily', points, archived: false,
    })),
  },
}]
const target = {
  title: 'Upgrade target history', target: 20, start: '2021-04-01', end: '2021-05-31',
  archivedOn: null, description: 'Production upgrade fixture', habits: [habit],
}
rows.push({ type: 'goal', data: { ...target, id: 'upgrade-goal', createdAt: at(target.start) } },
  { type: 'challenge', data: { ...target, id: 'upgrade-challenge', mode: 'count' } })
for (const { day, points } of history) {
  const id = 'upgrade-completion-' + day
  rows.push({ type: 'completion', data: { id, habit, day, at: at(day), points, xp: 10 } },
    { type: 'xp', data: { completion: id, habit, day, kind: 'award', amount: 10, at: at(day) } })
}
const source = {
  platform: 'android', app: 'com.habitline', schema: 'room-1',
  installation: 'upgrade-fixture', profile: 'upgrade-fixture', xpStep: 100,
}
fs.writeFileSync(process.argv[2], pack(source, rows), { flag: 'wx', mode: 0o600 })
