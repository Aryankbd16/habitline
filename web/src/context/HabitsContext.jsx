import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from './AuthContext'
import * as habitService from '../lib/habitService'
import { liveQuery } from 'dexie'
import { api } from '../lib/api'
import { canUseSnapshot, completionIntent, deviceDb, queueCompletion, sendPending, settleCompletion } from '../lib/deviceStore'
import { todayStr } from '../lib/dateUtils'
import { useToday } from '../lib/useToday'

const HabitsContext = createContext(null)

export function HabitsProvider({ children }) {
  const { user, loading, restoreSession } = useAuth()
  return <AccountHabits key={user?.id} userId={user?.id} authLoading={loading} restoreSession={restoreSession}>{children}</AccountHabits>
}

function AccountHabits({ userId, authLoading, restoreSession, children }) {
  const today = useToday()
  const [habits, setHabits] = useState([])
  const [completions, setCompletions] = useState([]) // ALL completions for user
  const [relationships, setRelationships] = useState([])
  const [summary, setSummary] = useState({ goals: [], rewards: null, achievements: [], personalChallenges: [] })
  const [loading, setLoading] = useState(Boolean(userId))
  const [awards, setAwards] = useState([])
  const [error, setError] = useState('')
  const [snapshotError, setSnapshotError] = useState('')
  const [pending, setPending] = useState([])
  const [syncing, setSyncing] = useState(false)
  const [queueError, setQueueError] = useState('')
  const request = useRef(0)
  const completionVersion = useRef(0)
  const flushing = useRef(null)
  const currentCompletions = useRef([])

  const applySnapshot = useCallback((snapshot, version) => {
    setHabits(snapshot.habits)
    if (version === completionVersion.current) {
      currentCompletions.current = snapshot.completions
      setCompletions(snapshot.completions)
      setSummary({
        goals: snapshot.goals ?? [], rewards: snapshot.rewards ?? null,
        achievements: snapshot.achievements ?? [], personalChallenges: snapshot.personalChallenges ?? [],
      })
    }
    setRelationships(snapshot.relationships)
  }, [])

  const reload = useCallback(async () => {
    if (!userId) return
    const next = ++request.current
    const version = completionVersion.current
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
      const snapshot = await api('/tracker?timeZone=' + encodeURIComponent(zone))
      if (snapshot.account !== userId) {
        await restoreSession()
        return
      }
      if (request.current !== next) return
      applySnapshot(snapshot, version)
      setError('')
      setSnapshotError('')
      if (version === completionVersion.current) await deviceDb.snapshots.put(snapshot).catch(() => {})
    } catch (error) {
      if (request.current !== next) return
      if (error.status === 401) {
        await restoreSession()
        return
      }
      const cached = canUseSnapshot(error) && await deviceDb.snapshots.get(userId).catch(() => null)
      if (request.current !== next) return
      if (cached) {
        applySnapshot(cached, version)
        setSnapshotError(error.message)
        setError('')
      } else setError(error.message)
    } finally {
      if (request.current === next) setLoading(false)
    }
  }, [userId, restoreSession, applySnapshot])

  useEffect(() => {
    if (!authLoading) reload()
  }, [authLoading, reload, today])

  const applyCompletion = useCallback(async (intent, { completion, awards: earned, goals, rewards, achievements, personalChallenges }) => {
    completionVersion.current++
    if (earned?.length) setAwards((current) => [...current, ...earned])
    const update = (records) => {
      const remaining = records.filter((record) => record.habitId !== intent.habitId || record.date !== intent.date)
      return completion ? [...remaining, completion] : remaining
    }
    currentCompletions.current = update(currentCompletions.current)
    setCompletions(currentCompletions.current)
    const nextSummary = { goals, rewards, achievements, personalChallenges }
    setSummary(nextSummary)
    await deviceDb.snapshots.where('account').equals(userId).modify((snapshot) => {
      snapshot.completions = update(snapshot.completions)
      Object.assign(snapshot, nextSummary)
    }).catch(() => {})
  }, [userId])

  const flush = useCallback(() => {
    if (flushing.current) return flushing.current
    setSyncing(true)
    setQueueError('')
    flushing.current = deviceDb.outbox.where('account').equals(userId).toArray()
      .then((intents) => sendPending(
        intents.sort((a, b) => a.date.localeCompare(b.date)),
        (intent) => api('/completions', { method: 'PUT', body: intent }),
        applyCompletion,
      ))
      .catch((error) => {
        setQueueError(error.message)
        if (error.status === 401) return restoreSession()
      })
      .finally(() => {
        flushing.current = null
        setSyncing(false)
      })
    return flushing.current
  }, [userId, applyCompletion, restoreSession])

  useEffect(() => {
    if (!userId) return
    const subscription = liveQuery(() => deviceDb.outbox.where('account').equals(userId).toArray())
      .subscribe({ next: setPending, error: (error) => setQueueError(error.message) })
    const resume = () => {
      reload()
      flush()
    }
    flush()
    window.addEventListener('online', resume)
    window.addEventListener('focus', resume)
    return () => {
      subscription.unsubscribe()
      window.removeEventListener('online', resume)
      window.removeEventListener('focus', resume)
    }
  }, [userId, flush, reload])

  const retryNeeded = Boolean(snapshotError || (queueError && pending.some((intent) => !intent.error)))
  useEffect(() => {
    if (!userId || !retryNeeded) return
    const timer = setInterval(() => { reload(); flush() }, 30000)
    return () => clearInterval(timer)
  }, [userId, retryNeeded, reload, flush])

  const addHabit = useCallback(
    async (input) => {
      await habitService.createHabit(input)
      await reload()
    },
    [reload]
  )

  const editHabit = useCallback(
    async (habitId, changes) => {
      await habitService.updateHabit(habitId, changes)
      await reload()
    },
    [reload]
  )

  const appendHabitTarget = useCallback(async (habitId, target) => {
    await habitService.appendHabitTarget(habitId, target)
    await reload()
  }, [reload])

  const deleteHabit = useCallback(
    async (habitId) => {
      await habitService.deleteHabitPermanently(habitId)
      await reload()
    },
    [reload]
  )

  const setCompletion = useCallback(
    async (habitId, date, completed) => {
      const habit = habits.find(({ id }) => id === habitId)
      if (!habit || date !== todayStr()) throw new Error('Choose a habit scheduled for today.')
      const prior = currentCompletions.current.find((record) => record.habitId === habitId && record.date === date)
      const intent = completionIntent(userId, habit, date, completed, prior, Intl.DateTimeFormat().resolvedOptions().timeZone)
      try {
        await queueCompletion(intent)
      } catch (error) {
        if (error.name !== 'MissingAPIError' && error.name !== 'InvalidStateError' && error.name !== 'QuotaExceededError') throw error
        const result = await api('/completions', { method: 'PUT', body: intent })
        await applyCompletion(intent, result)
        return
      }
      // Join a running drain and check again in case the new intent was queued
      // after that drain took its snapshot.
      if (flushing.current) await flushing.current
      await flush()
    },
    [userId, habits, flush, applyCompletion]
  )

  const addRelationship = useCallback(async (habitId, relatedHabitId, relationshipType) => {
    await habitService.createHabitRelationship(habitId, relatedHabitId, relationshipType)
    await reload()
  }, [reload])

  const removeRelationship = useCallback(async (relationshipId) => {
    await habitService.deleteHabitRelationship(relationshipId)
    await reload()
  }, [reload])

  const activeHabits = useMemo(() => habits.filter((h) => !h.isArchived), [habits])

  const value = {
    habits,
    activeHabits,
    completions,
    relationships,
    ...summary,
    loading,
    addHabit,
    editHabit,
    appendHabitTarget,
    deleteHabit,
    setCompletion,
    awards,
    dismissAwards: () => setAwards([]),
    error,
    snapshotError,
    pending,
    syncing,
    queueError,
    retryPending: flush,
    discardPending: settleCompletion,
    addRelationship,
    removeRelationship,
    reload,
  }

  return <HabitsContext.Provider value={value}>{children}</HabitsContext.Provider>
}

export function useHabits() {
  const ctx = useContext(HabitsContext)
  if (!ctx) throw new Error('useHabits must be used within HabitsProvider')
  return ctx
}
