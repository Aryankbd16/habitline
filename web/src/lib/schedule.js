import { addDays, dayOfWeek } from './dateUtils.js'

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

export function frequencyProgress(habit, dates, date) {
  const { frequency } = scheduleOn(habit, date)
  if (!isFlexibleFrequency(frequency)) return null
  const weekly = frequency.type === 'weekly_count'
  const start = weekly ? addDays(date, -((dayOfWeek(date) + 6) % 7)) : `${date.slice(0, 7)}-01`
  const completed = [...new Set(dates)].filter((mark) => mark >= start && mark <= date).length
  return `${completed} of ${frequency.target} this ${weekly ? 'week' : 'month'}`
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
