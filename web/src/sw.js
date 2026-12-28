import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { deviceDb } from './lib/deviceStore.js'
import { addDays, todayStr } from './lib/dateUtils.js'
import { planReminders, reminderBody, reminderLink } from './lib/reminders.js'

precacheAndRoute(self.__WB_MANIFEST)
cleanupOutdatedCaches()
registerRoute(new NavigationRoute(createHandlerBoundToURL('/index.html'), { denylist: [/^\/api(?:\/|$)/] }))
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

async function schedule({ account, enabled, privateText }) {
  if (!enabled || !account) {
    for (const notification of await self.registration.getNotifications()) notification.close()
    return
  }
  const [snapshot, pending] = await Promise.all([
    deviceDb.snapshots.get(account),
    deviceDb.outbox.where('account').equals(account).toArray(),
  ])
  const now = new Date()
  const plan = snapshot ? planReminders({ ...snapshot, pending }, now) : { due: [], valid: [] }
  const valid = new Set(plan.valid)
  for (const notification of await self.registration.getNotifications()) {
    if (!valid.has(notification.tag)) notification.close()
  }
  const date = todayStr(now)
  await deviceDb.reminderClaims.where('date').below(addDays(date, -45)).delete()
  await deviceDb.reminderActions.where('date').below(date).delete()
  for (const { habit, slot, progress, tag } of plan.due) {
    if (await deviceDb.reminderClaims.get(tag)) continue
    await deviceDb.reminderClaims.add({ tag, date })
    const data = { account, habitId: habit.id, date }
    const title = privateText ? 'Habitline' : habit.name
    const options = {
      tag, data, icon: '/icon-192.png',
      body: privateText ? 'You have a habit reminder.' : reminderBody(habit, progress, slot, date),
    }
    if (self.Notification?.maxActions > 0) options.actions = [{ action: 'complete', title: 'Mark Complete' }]
    try {
      await self.registration.showNotification(title, options)
    } catch (error) {
      await deviceDb.reminderClaims.delete(tag)
      throw error
    }
  }
}

let scheduling = Promise.resolve()
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'HABITLINE_REMINDERS') return
  const reconcile = () => schedule(event.data)
  scheduling = scheduling.then(reconcile, reconcile)
  event.waitUntil(scheduling)
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data
  if (!data?.account || !data.habitId || !data.date) return
  event.waitUntil((async () => {
    let actionToken
    if (event.action === 'complete' && todayStr() === data.date) {
      const token = crypto.randomUUID()
      try {
        await deviceDb.reminderActions.add({ token, ...data })
        actionToken = token
      } catch {
        // The habit details remain available when storage is blocked.
      }
    }
    const url = reminderLink(data, actionToken)
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin)
    if (existing?.navigate) {
      const navigated = await existing.navigate(url).catch(() => null)
      if (navigated) return navigated.focus()
    }
    return self.clients.openWindow(url)
  })())
})
