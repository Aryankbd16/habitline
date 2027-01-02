const fs = require('node:fs')
const { pack } = require('../../server/portable-archive.cjs')

const mode = process.argv[3]
if (!['9', '10', '11', 'flexible'].includes(mode)) throw new Error('Expected baseline 9, baseline 10, baseline 11, or flexible')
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
const historyHabit = rows[0].data
if (mode === '10' || mode === '11') {
  historyHabit.evolution = history.map(({ from }, index) => ({
    id: 'upgrade-evolution-' + index, from, name: 'Read', quantity: String(10 * (index + 1)),
    unit: 'pages', note: index ? 'Increased the target' : '',
  }))
}
rows.push({
  type: 'habit',
  data: {
    ...historyHabit, id: 'upgrade-fixed', name: 'UpgradeFixed', evolution: undefined,
    reminderTime: null, reminderDays: null,
    revisions: [{ ...historyHabit.revisions[0], id: 'upgrade-fixed-schedule', days: 42,
      frequency: 'weekly', archived: true }],
  },
})
const target = {
  title: 'Upgrade target history', target: 20, start: '2021-04-01', end: '2021-05-31',
  archivedOn: null, description: 'Production upgrade fixture', habits: [habit],
}
rows.push({ type: 'goal', data: { ...target, id: 'upgrade-goal', createdAt: at(target.start) } },
  { type: 'challenge', data: { ...target, id: 'upgrade-challenge', mode: 'count' } })
for (const [index, { day, points }] of history.entries()) {
  const id = 'upgrade-completion-' + day
  rows.push({ type: 'completion', data: { id, habit, day, at: at(day), points, xp: 10,
    ...((mode === '10' || mode === '11') && { targetVersion: historyHabit.evolution[index].id }) } },
    { type: 'xp', data: { completion: id, habit, day, kind: 'award', amount: 10, at: at(day) } })
}
const source = {
  platform: 'android', app: 'com.habitline', schema: 'room-1',
  installation: 'upgrade-fixture', profile: 'upgrade-fixture', xpStep: 100,
}
const records = mode === 'flexible' ? [['weekly_count', 3], ['monthly_count', 8]].map(([frequency, count]) => ({
  type: 'habit',
  data: {
    ...historyHabit, id: 'upgrade-' + frequency, name: 'Upgrade ' + frequency, evolution: undefined,
    revisions: [{ ...historyHabit.revisions[0], id: 'upgrade-schedule-' + frequency, frequency, target: count }],
  },
})) : rows
// Remove omitted optional properties before the strict record validator runs.
for (const record of records) {
  if (record.data.evolution === undefined) delete record.data.evolution
}
fs.writeFileSync(process.argv[2], pack(source, records), { flag: 'wx', mode: 0o600 })
