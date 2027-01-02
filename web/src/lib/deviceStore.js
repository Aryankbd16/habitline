import Dexie from 'dexie'
import { scheduleOn } from './schedule.js'

export const deviceDb = new Dexie('habitline-web-device')
deviceDb.version(1).stores({
  snapshots: 'account',
  outbox: '[account+habitId+date], account',
  reminderClaims: '&tag, date',
})
deviceDb.version(2).stores({ reminderActions: '&token, date' })

const sessionKey = 'habitline:offline-session'

export function rememberSession(user) {
  try {
    if (user) localStorage.setItem(sessionKey, JSON.stringify({ user, expires: Date.now() + 30 * 86400000 }))
    else localStorage.removeItem(sessionKey)
  } catch {
    // Private browsing can deny persistent storage.
  }
}

export function rememberedSession() {
  try {
    const entry = JSON.parse(localStorage.getItem(sessionKey))
    return entry?.expires > Date.now() ? entry.user : null
  } catch {
    return null
  }
}

export function isSessionChange(event) {
  return event.key === sessionKey || event.key === null
}

export function completionIntent(account, habit, date, completed, prior, timeZone, id = crypto.randomUUID()) {
  return {
    account, habitId: habit.id, date, completed, timeZone,
    operation: { account, id, expectedId: prior?.id ?? null,
      targetVersion: habit.evolution?.findLast((version) => version.from <= date)?.id ?? null,
      points: scheduleOn(habit, date).points ?? habit.points, xpValue: habit.xpValue },
  }
}

export async function queueCompletion(intent) {
  const { account, habitId, date } = intent
  return deviceDb.transaction('rw', deviceDb.outbox, async () => {
    if (await deviceDb.outbox.get([account, habitId, date])) {
      throw new Error('A completion change is already pending for this habit and day.')
    }
    await deviceDb.outbox.add(intent)
  })
}

export async function settleCompletion(intent, error) {
  const key = [intent.account, intent.habitId, intent.date]
  await deviceDb.transaction('rw', deviceDb.outbox, async () => {
    const current = await deviceDb.outbox.get(key)
    if (current?.operation.id !== intent.operation.id) return
    if (error) await deviceDb.outbox.put({ ...current, error })
    else await deviceDb.outbox.delete(key)
  })
}

export const canUseSnapshot = (error) => error.network || error.status >= 500

export async function sendPending(intents, send, onResult, settle = settleCompletion) {
  for (const intent of intents) {
    if (intent.error) continue
    let result
    try {
      result = await send(intent)
    } catch (error) {
      if (canUseSnapshot(error) || error.status === 401 || error.status === 403) throw error
      await settle(intent, error.message)
      continue
    }
    await onResult(intent, result)
    await settle(intent)
  }
}
