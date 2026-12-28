import { addDays, dayOfWeek, daysInMonth } from './dateUtils.js'

export const mondayOf = (date) => addDays(date, -((dayOfWeek(date) + 6) % 7))

export const scheduleOn = (habit, date) => habit.scheduleHistory?.find((entry) => date < entry.until) || habit
export const isFlexibleFrequency = (freq) => ['weekly_count', 'monthly_count'].includes(freq?.type)

export function isHabitScheduledOn(habit, dateStr) {
  if (habit.firstEffectiveOn && dateStr < habit.firstEffectiveOn) return false
  const schedule = scheduleOn(habit, dateStr)
  if (schedule.isArchived) return false
  if (schedule.startDate && dateStr < schedule.startDate) return false

  const freq = schedule.frequency || { type: 'daily' }
  if (freq.type === 'daily') return true
  if (freq.type === 'weekly') {
    const days = freq.days && freq.days.length ? freq.days : [0, 1, 2, 3, 4, 5, 6]
    return days.includes(dayOfWeek(dateStr))
  }
  return true
}

export function targetProgress(habit, dates, date) {
  const { frequency } = scheduleOn(habit, date)
  if (!isFlexibleFrequency(frequency) || (habit.firstEffectiveOn && date < habit.firstEffectiveOn)) return null
  const weekly = frequency.type === 'weekly_count'
  const month = date.slice(0, 7)
  const start = weekly ? mondayOf(date) : `${month}-01`
  const end = weekly ? addDays(start, 6) : `${month}-${daysInMonth(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1)}`
  const completed = [...new Set(dates)].filter((mark) => mark >= start && mark <= date).length
  const target = frequency.target
  const remaining = Math.max(0, target - completed)
  return { start, end, period: weekly ? 'week' : 'month', completed, target, remaining,
    achieved: remaining === 0, daysRemaining: Math.round((Date.parse(end) - Date.parse(date)) / 86400000) + 1,
    percent: Math.min(100, Math.round(completed / target * 100)) }
}

export function frequencyProgress(habit, dates, date) {
  const progress = targetProgress(habit, dates, date)
  return progress ? `${progress.completed} of ${progress.target} this ${progress.period}` : null
}

export function frequencyLabel(freq) {
  if (!freq || freq.type === 'daily') return 'Daily'
  if (freq.type === 'weekly') {
    if (!freq.days || freq.days.length === 7) return 'Every day (weekly)'
    const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    return freq.days.map((d) => labels[d]).join(', ')
  }
  if (isFlexibleFrequency(freq)) return `${freq.target} per ${freq.type === 'weekly_count' ? 'week' : 'month'}`
  return 'Custom'
}
