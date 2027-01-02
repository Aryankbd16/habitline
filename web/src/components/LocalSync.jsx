import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { useHabits } from '../context/HabitsContext'

const button = 'font-bold underline disabled:opacity-50'
const reasons = {
  stale_base: 'Both devices changed this record after their last shared version.',
  evolution_conflict: 'The target history changed and the existing completion references must be kept.',
  dependency_conflict: 'This change depends on a different habit, schedule or target version.',
  occurrence_conflict: 'There is already a completion for this habit and date.',
}

function Version({ title, mutation }) {
  const data = mutation?.record?.data
  return <div className="min-w-0 space-y-1 break-words">
    <p className="font-semibold">{title}</p>
    {!mutation ? <p>No retained version</p> : mutation.kind === 'delete' ? <p>Removal</p> : <>
      <p>{data?.name ?? data?.title ?? mutation.entity}</p>
      {data?.description && <p>{data.description}</p>}
      {data?.day && <p>{data.day}</p>}
      {data?.target != null && <p>Target {data.target}</p>}
      {data?.evolution?.length > 0 && <ul className="text-xs">
        {data.evolution.map((version) => <li key={version.id}>{version.from} · {version.name} · {version.quantity} {version.unit}</li>)}
      </ul>}
      {data?.revisions?.at(-1) && <p>Latest schedule starts {data.revisions.at(-1).start}{data.revisions.at(-1).archived ? ' · Archived' : ''}</p>}
    </>}
  </div>
}

export default function LocalSync() {
  const { reload } = useHabits()
  const [devices, setDevices] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [review, setReview] = useState(null)
  const status = useRef(null)
  const requested = devices?.some((device) => device.requested === 1)

  useEffect(() => {
    const updated = JSON.stringify(devices?.map(({ id, lastSuccessAt }) => [id, lastSuccessAt]) ?? [])
    if (!devices) return
    if (status.current && updated !== status.current) reload()
    status.current = updated
  }, [devices, reload])

  useEffect(() => {
    let active = true
    let inFlight = false
    async function refresh() {
      if (inFlight || document.hidden) return
      inFlight = true
      try {
        const result = await api('/sync', { sameOrigin: true })
        if (active) {
          setDevices(result.devices)
          setError('')
        }
      } catch (error) {
        if (active) setError(error.message)
      } finally {
        inFlight = false
      }
    }
    refresh()
    const timer = setInterval(refresh, requested ? 5000 : 20000)
    window.addEventListener('online', refresh)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('online', refresh)
    }
  }, [requested])

  async function run(action) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch (error) {
      setError(error.message)
    } finally {
      setBusy(false)
    }
  }

  function load(device) {
    return run(async () => {
      const result = await api(device ? '/sync/' + encodeURIComponent(device) : '/sync', {
        method: device ? 'POST' : 'GET', sameOrigin: true,
      })
      setDevices(result.devices)
      setMessage(device ? 'Sync requested. Open Local Wi-Fi pairing in Android Profile to continue.' : '')
    })
  }

  function inspect(device, offset) {
    return run(async () => {
      const result = await api('/sync/' + encodeURIComponent(device) + '/conflicts?offset=' + offset, { sameOrigin: true })
      setReview({ device, offset, ...result })
    })
  }

  return <div className="space-y-3 text-sm">
    {!devices && !error && <p role="status">Loading synchronization status…</p>}
    {devices?.length === 0 && <p>Pair an Android phone to synchronize tracker data.</p>}
    {devices?.map(device => <div key={device.id} className="space-y-1">
      <p className="font-semibold">{device.name}</p>
      <p>{device.initialized ? device.pending + ' laptop changes awaiting acknowledgment' : 'Initial review is required on Android'}</p>
      <p>{device.lastSuccessAt ? 'Last sync ' + new Date(device.lastSuccessAt).toLocaleString() : 'No successful synchronization yet'}</p>
      {device.conflicts > 0 && <p>{device.conflicts} unresolved {device.conflicts === 1 ? 'conflict' : 'conflicts'} ·{' '}
        <button type="button" className={button} disabled={busy} onClick={() => inspect(device.id, 0)}>Review conflicts</button>
      </p>}
      {device.requested === 1 && <p>Waiting for Android to connect.</p>}
      <button type="button" className={button} disabled={busy} onClick={() => load(device.id)}>{device.requested ? 'Request sync again' : 'Sync Now'}</button>
    </div>)}
    {review && <section aria-label="Sync conflict" className="space-y-2 rounded-xl border border-[var(--border-color)] p-3">
      {review.conflict ? <>
        <p>{reasons[review.conflict.reason] ?? ('Sync conflict · ' + review.conflict.reason.replaceAll('_', ' '))}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Version title="Android change" mutation={review.conflict.candidate} />
          <Version title="Laptop version" mutation={review.conflict.authority?.operation} />
        </div>
        <p>{review.conflict.resolvable
          ? 'Use the laptop version from the conflict screen in Android Local Wi-Fi pairing. Android applies the record before acknowledging the conflict.'
          : 'Both versions are retained for review. This conflict cannot be resolved automatically.'}</p>
      </> : <p>No conflict at this position. Refresh the review if the phone recently synchronized.</p>}
      <div className="flex flex-wrap gap-3">
        <button type="button" className={button} disabled={busy || review.offset === 0} onClick={() => inspect(review.device, review.offset - 1)}>Previous conflict</button>
        <button type="button" className={button} disabled={busy || !review.conflict || review.offset + 1 >= (devices?.find(({ id }) => id === review.device)?.conflicts ?? 0)} onClick={() => inspect(review.device, review.offset + 1)}>Next conflict</button>
        <button type="button" className={button} disabled={busy} onClick={() => inspect(review.device, review.offset)}>Refresh review</button>
        <button type="button" className={button} onClick={() => setReview(null)}>Close review</button>
      </div>
    </section>}
    <button type="button" className="underline disabled:opacity-50" disabled={busy} onClick={() => load()}>Refresh sync status</button>
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </div>
}
