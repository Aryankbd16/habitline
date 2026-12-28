import { useEffect, useState } from 'react'
import { useHabits } from '../context/HabitsContext'
import { useAuth } from '../context/AuthContext'
import { planReminders, preferenceKey, reminderPermission } from '../lib/reminders'

const changeEvent = 'habitline-reminder-preferences'

function preference(account) {
  try {
    return JSON.parse(localStorage.getItem(preferenceKey(account))) ?? { enabled: false, privateText: true }
  } catch {
    return { enabled: false, privateText: true }
  }
}

export function ReminderScheduler() {
  const { user, loading: authLoading } = useAuth()
  const { habits, completions, pending, loading } = useHabits()
  const account = user?.id

  useEffect(() => {
    const serviceWorker = navigator.serviceWorker
    if (!serviceWorker || authLoading || loading || reminderPermission() === 'unsupported') return
    let timer
    let active = true
    function update() {
      clearTimeout(timer)
      const { enabled, privateText } = preference(account)
      const canNotify = Boolean(account && enabled && reminderPermission() === 'granted')
      if (serviceWorker.controller) {
        serviceWorker.controller.postMessage({ type: 'HABITLINE_REMINDERS', account, enabled: canNotify, privateText })
      }
      if (canNotify && active) {
        const { next } = planReminders({ habits, completions, pending })
        // Re-evaluate after sleep, clock or timezone changes even when there
        // are no more scheduled slots for today.
        timer = setTimeout(update, Math.min(60000, Math.max(100, next - Date.now() + 50)))
      }
    }
    update()
    serviceWorker.addEventListener('controllerchange', update)
    window.addEventListener(changeEvent, update)
    window.addEventListener('focus', update)
    window.addEventListener('storage', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      active = false
      clearTimeout(timer)
      serviceWorker.removeEventListener('controllerchange', update)
      window.removeEventListener(changeEvent, update)
      window.removeEventListener('focus', update)
      window.removeEventListener('storage', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [account, authLoading, loading, habits, completions, pending])

  return null
}

export function ReminderSettings() {
  const { user } = useAuth()
  const [settings, setSettings] = useState(() => preference(user.id))
  const [permission, setPermission] = useState(reminderPermission)
  const [controlled, setControlled] = useState(() => Boolean(navigator.serviceWorker?.controller))
  const [error, setError] = useState('')

  useEffect(() => {
    const update = () => {
      setPermission(reminderPermission())
      setControlled(Boolean(navigator.serviceWorker?.controller))
      setSettings(preference(user.id))
    }
    window.addEventListener('focus', update)
    window.addEventListener('storage', update)
    navigator.serviceWorker?.addEventListener('controllerchange', update)
    return () => {
      window.removeEventListener('focus', update)
      window.removeEventListener('storage', update)
      navigator.serviceWorker?.removeEventListener('controllerchange', update)
    }
  }, [user.id])

  function save(next) {
    localStorage.setItem(preferenceKey(user.id), JSON.stringify(next))
    setSettings(next)
    window.dispatchEvent(new Event(changeEvent))
  }

  async function toggle() {
    setError('')
    try {
      if (settings.enabled) return save({ ...settings, enabled: false })
      const next = permission === 'granted' ? permission : await Notification.requestPermission()
      setPermission(next)
      if (next === 'granted') save({ ...settings, enabled: true })
    } catch {
      setError('Browser reminder settings could not be saved.')
    }
  }

  return <div className="space-y-2 text-sm">
    <p>Set reminder days and times in a habit’s editor. Keep Habitline open for reminders. A suspended tab can delay delivery.</p>
    {permission === 'unsupported' ? <p>Browser reminders require a secure origin with service-worker and notification support.</p> :
      permission === 'denied' ? <p>Notifications are blocked. Allow them for Habitline in your browser’s site settings, then reopen this page.</p> :
        <button type="button" className="underline font-bold" onClick={toggle}>
          {settings.enabled ? 'Turn off browser reminders' : 'Enable browser reminders'}
        </button>}
    {settings.enabled && permission === 'granted' && <label className="flex items-center gap-2">
      <input type="checkbox" checked={!settings.privateText} onChange={(event) => {
        try { save({ ...settings, privateText: !event.target.checked }) } catch { setError('Browser reminder settings could not be saved.') }
      }} />
      Show habit names and tailored prompts in notifications
    </label>}
    {permission !== 'unsupported' && !controlled && <p>Reminders are waiting for the installed app worker. Reload after the app finishes loading.</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}
