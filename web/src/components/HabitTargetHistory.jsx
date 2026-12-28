import { useState } from 'react'
import { useHabits } from '../context/HabitsContext'

const inputClass = 'w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface-elevated)] px-3 py-2'
const buttonClass = 'rounded-lg border border-[var(--border-color)] px-3 py-2 text-sm font-semibold disabled:opacity-50'

export default function HabitTargetHistory({ habit, completions, today }) {
  const { appendHabitTarget } = useHabits()
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [historyLimit, setHistoryLimit] = useState(7)
  const versions = habit.evolution ?? []
  const previous = versions.at(-1)
  const versionsById = new Map(versions.map((version) => [version.id, version]))
  const history = completions.filter((mark) => mark.habitId === habit.id && mark.date <= today)
    .sort((a, b) => b.date.localeCompare(a.date))
  const recent = history.slice(0, historyLimit)

  function openForm() {
    setError('')
    setDraft({
      expectedVersion: previous?.id ?? null,
      name: habit.name,
      quantity: previous?.quantity ?? '',
      unit: previous?.unit ?? '',
      from: today,
      note: '',
    })
  }

  async function save(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      await appendHabitTarget(habit.id, draft)
      setDraft(null)
    } catch (error) {
      setError(error.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="grid gap-4 rounded-3xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-6 text-sm md:grid-cols-2">
      <section aria-label="Habit Evolution" className="space-y-3">
        <h2 className="text-lg font-extrabold">Habit Evolution</h2>
        {versions.length > 0 ? (
          <ol className="space-y-1">
            {[...versions].reverse().map((version) => (
              <li key={version.id}>
                <time dateTime={version.from}>{version.from}</time>
                {' · '}{version.name}{' · '}{version.quantity} {version.unit}
                {version.note && <p className="text-[var(--text-muted)]">{version.note}</p>}
              </li>
            ))}
          </ol>
        ) : <p className="text-[var(--text-muted)]">No measured target recorded yet.</p>}
        {!habit.isArchived && !draft && (
          <button type="button" className={buttonClass} onClick={openForm}>
            {previous ? 'Add target version' : 'Record initial target'}
          </button>
        )}
        {draft && (
          <form onSubmit={save} className="space-y-2">
            <fieldset disabled={saving} className="space-y-2">
              {[
                { key: 'name', label: 'Habit name at this target', maxLength: 120, readOnly: draft.expectedVersion === null },
                { key: 'quantity', label: 'Target quantity', inputMode: 'decimal', maxLength: 11 },
                { key: 'unit', label: 'Measurement unit', maxLength: 40 },
                { key: 'from', label: 'Effective from', type: 'date', min: habit.startDate, max: today },
                { key: 'note', label: 'Note (optional)', maxLength: 240 },
              ].map(({ key, label, ...props }) => (
                <label key={key} className="block">
                  {label}
                  <input {...props} className={inputClass} required={key !== 'note'} value={draft[key]}
                    onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />
                </label>
              ))}
              {error && <p role="alert" className="text-rose-500">{error}</p>}
              <div className="flex gap-2">
                <button type="submit" className={buttonClass}>Save target</button>
                <button type="button" className={buttonClass} onClick={() => setDraft(null)}>Cancel</button>
              </div>
            </fieldset>
          </form>
        )}
      </section>
      <section aria-label="Recent Completions" className="space-y-3">
        <h2 className="text-lg font-extrabold">Recent Completions</h2>
        {recent.length > 0 ? (
          <ul className="space-y-1">
            {recent.map((mark) => {
              const target = versionsById.get(mark.targetVersion)
              const label = target ? `${target.quantity} ${target.unit}`
                : (versions.length || mark.targetVersion) ? 'Target unrecorded' : ''
              return (
                <li key={mark.id}>
                  <time dateTime={mark.date}>{mark.date}</time>
                  {label && <> · {label}</>}
                </li>
              )
            })}
          </ul>
        ) : <p className="text-[var(--text-muted)]">No completions yet.</p>}
        {history.length > historyLimit && <button type="button" className={buttonClass}
          onClick={() => setHistoryLimit((limit) => limit + 30)}>Show more completions</button>}
      </section>
    </div>
  )
}
