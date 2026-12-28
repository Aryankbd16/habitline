import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useHabits } from '../context/HabitsContext'
import { summarizeDay } from '../lib/calculations'
import { useToday } from '../lib/useToday'
import MonthCalendar from '../components/MonthCalendar'
import ContributionGrid from '../components/ContributionGrid'
import EmptyState from '../components/EmptyState'
import { CalendarDays, Check, X } from 'lucide-react'

export default function CalendarPage() {
  const { habits, completions } = useHabits()
  const today = useToday()
  const [query] = useSearchParams()
  const requested = query.get('date')
  const initialDate = /^\d{4}-\d\d-\d\d$/.test(requested) && requested <= today &&
    Number.isFinite(Date.parse(requested)) ? requested : today
  const [chosenDate, setSelectedDate] = useState(null)
  const selectedDate = chosenDate || initialDate
  const [selectedHabitId, setSelectedHabitId] = useState(() => habits.some(({ id }) => id === query.get('habit')) ? query.get('habit') : 'all')

  const completionsByDate = useMemo(() => {
    const map = new Map()
    for (const c of completions) {
      if (!map.has(c.date)) map.set(c.date, [])
      map.get(c.date).push(c)
    }
    return map
  }, [completions])

  const summary = (date) => summarizeDay(habits, completionsByDate.get(date) || [], date)
  const dayStatus = (date) => {
    const { scheduled, completed, done } = summary(date)
    if (!scheduled.length) return done.length ? 'completed' : 'none'
    if (completed === scheduled.length) return 'completed'
    if (done.length) return 'partial'
    return date === today ? 'none' : 'missed'
  }
  const overallIntensity = (date) => {
    const { completion, done } = summary(date)
    return completion === 0 ? Number(done.length > 0) : completion < 50 ? 1 : completion < 100 ? 2 : 3
  }
  const habitIntensity = (habitId) => (date) => summary(date).doneIds.has(habitId) ? 3 : 0
  const { scheduled, done: selectedDayCompletions, doneIds: selectedDayDone, completed, completion, earned } = summary(selectedDate)
  const scheduledIds = new Set(scheduled.map(({ id }) => id))
  const selectedDayHabits = [...scheduled, ...habits.filter(({ id }) => selectedDayDone.has(id) && !scheduledIds.has(id))]

  return (
    <div className="space-y-8 animate-rise">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[var(--text-main)]">
          Calendar & Activity
        </h1>
      </div>

      {/* Month Calendar Card */}
      <div className="rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-color)] p-6 sm:p-7 shadow-xs">
        <MonthCalendar dayStatus={dayStatus} onSelectDate={setSelectedDate} selectedDate={selectedDate} />
      </div>

      {/* Selected Day Details Card */}
      <div className="rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-color)] p-6 sm:p-7 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4 border-b border-[var(--border-color)] pb-4">
          <div className="flex items-center gap-2">
            <h3 className="font-extrabold text-lg text-[var(--text-main)] tracking-tight">
              {selectedDate === today ? 'Today' : new Date(selectedDate + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
            </h3>
            {selectedDate === today && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-[var(--accent)]/15 text-[var(--accent)] border border-[var(--accent)]/30">
                Current Day
              </span>
            )}
          </div>
          <span className="text-xs font-mono-num font-bold text-[var(--text-muted)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 rounded-xl border border-[var(--border-color)] self-start sm:self-auto">
            {completed} of {scheduled.length} done · {selectedDayCompletions.length} logged · {scheduled.length ? completion + '%' : '—'} · {earned} pts
          </span>
        </div>

        {selectedDayHabits.length === 0 ? (
          <p className="text-sm font-semibold text-[var(--text-muted)] py-6 text-center">
            No habits scheduled for this day.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--border-color)]">
            {selectedDayHabits.map((h) => {
              const mark = selectedDayCompletions.find((item) => item.habitId === h.id)
              const version = h.evolution?.find(({ id }) => id === mark?.targetVersion)
              return (
              <li key={h.id} className="flex items-center gap-3.5 py-3.5">
                <span className="text-xl w-10 h-10 rounded-2xl bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] flex items-center justify-center shrink-0 shadow-2xs">
                  {h.icon}
                </span>
                <div className="flex-1 min-w-0">
                  <span className="text-sm font-bold text-[var(--text-main)] block truncate">{version?.name ?? h.name}</span>
                  <span className="text-[11px] font-mono-num font-semibold text-[var(--text-muted)]">
                    +{mark?.pointsEarned ?? h.points} pts
                    {version ? ' · ' + version.quantity + ' ' + version.unit : mark && (h.evolution?.length || mark.targetVersion) ? ' · Target unrecorded' : ''}
                  </span>
                </div>
                {selectedDayDone.has(h.id) ? (
                  <span className="flex items-center gap-1.5 text-xs font-extrabold text-[var(--accent)] bg-[var(--accent)]/15 px-3 py-1.5 rounded-full border border-[var(--accent)]/30 shadow-2xs">
                    <Check size={14} strokeWidth={3} /> Done
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-subtle)] bg-[var(--bg-surface-elevated)] px-3 py-1.5 rounded-full border border-[var(--border-color)]">
                    <X size={14} strokeWidth={2.4} /> {selectedDate < today ? 'Missed' : 'Scheduled'}
                  </span>
                )}
              </li>
            )})}
          </ul>
        )}
      </div>

      {/* Activity History Grid Card */}
      <div className="rounded-3xl bg-[var(--bg-surface)] border border-[var(--border-color)] p-6 sm:p-7 shadow-xs">
        <div className="flex items-center justify-between mb-5 gap-3 flex-wrap">
          <div>
            <h3 className="font-extrabold text-base sm:text-lg text-[var(--text-main)] tracking-tight">Activity History</h3>
            <p className="text-xs text-[var(--text-muted)] font-medium mt-0.5">Consistency matrix over the past 17 weeks</p>
          </div>
          <select
            value={selectedHabitId}
            onChange={(e) => setSelectedHabitId(e.target.value)}
            className="bg-[var(--bg-surface-elevated)] text-[var(--text-main)] rounded-2xl px-4 py-2.5 text-xs font-bold outline-none border border-[var(--border-color)] focus:border-[var(--accent)] transition cursor-pointer"
          >
            <option value="all" className="bg-[var(--bg-surface)]">All habits overview</option>
            {habits.map((h) => (
              <option key={h.id} value={h.id} className="bg-[var(--bg-surface)]">{h.name}</option>
            ))}
          </select>
        </div>
        {habits.length === 0 ? (
          <EmptyState icon={CalendarDays} title="No history yet" subtitle="Complete a habit to see your activity here." />
        ) : (
          <ContributionGrid intensityFor={selectedHabitId === 'all' ? overallIntensity : habitIntensity(selectedHabitId)} />
        )}
      </div>
    </div>
  )
}
