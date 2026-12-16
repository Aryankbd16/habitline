import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'

const request = (path = '', options) => api('/pairing' + path, { ...options, sameOrigin: true })
const keyOf = ({ name, ip }) => JSON.stringify([name, ip])
const time = value => value ? new Date(value).toLocaleString() : '—'
const fingerprint = value => value?.match(/.{1,8}/g)?.join(' ') || '—'
const button = 'rounded-xl border border-[var(--border-subtle)] px-4 py-2 text-sm font-semibold disabled:opacity-50'
const field = 'w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-sm'

export default function LocalPairing({ account }) {
  const [data, setData] = useState(null)
  const [choice, setChoice] = useState('')
  const [transfer, setTransfer] = useState(null)
  const [expiredId, setExpiredId] = useState(null)
  const [code, setCode] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const version = ++latest.current
    try {
      const next = await request()
      if (version === latest.current) setData(next)
    } catch (error) {
      if (version === latest.current) setData({ error: error.message })
    }
  }, [])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { if (!document.hidden) void refresh() }, 3000)
    return () => { clearInterval(timer); latest.current++ }
  }, [refresh])
  const offer = data?.offers?.[0]
  const selected = data?.selected
  const openId = offer?.state === 'open' && offer.id !== expiredId && offer.expires > Date.now() ? offer.id : null
  const displayedId = transfer?.offer.id
  useEffect(() => {
    if (!openId || openId === displayedId) return
    let active = true
    request('/offers/' + openId + '/display', { method: 'POST' })
      .then(result => { if (active) setTransfer(result) })
      .catch(() => { if (active) setNotice('Could not load the pairing code. Reopen Settings to try again.') })
    return () => { active = false }
  }, [openId, displayedId])
  useEffect(() => {
    if (!offer?.id || offer.state !== 'open') return
    const timer = setTimeout(() => {
      setExpiredId(offer.id)
      setTransfer(null)
      void refresh()
    }, Math.max(0, offer.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [offer?.id, offer?.state, offer?.expires, refresh])
  useEffect(() => {
    if (transfer && (offer?.state !== 'open' || offer?.id !== transfer.offer.id) && !busy) setTransfer(null)
  }, [offer, transfer, busy])
  if (!data) return <p role="status">Checking Wi-Fi pairing…</p>
  if (data.error) return <p role="alert">{data.error}</p>
  const address = data.interfaces.find(row => keyOf(row) === choice)
    || data.interfaces.find(row => row.name === selected?.name && row.ip === selected?.ip) || data.interfaces[0]
  async function act(action) {
    if (busy) return
    setBusy(true)
    setNotice('')
    try { await action(); await refresh() }
    catch (error) { setNotice(error.message); await refresh() }
    finally { setBusy(false) }
  }
  return <div className="max-w-3xl space-y-4 text-sm">
    <div aria-live="polite">
      {data.state === 'available' ? <p>Listening on <strong>{selected.name}</strong> ({selected.ip}:{selected.port}).</p>
        : data.state === 'interface_unavailable' ? <p>The saved Wi-Fi address is unavailable. Select an active address.</p>
          : <p>Wi-Fi pairing is off.</p>}
      {data.fingerprint && <p className="mt-2">Laptop fingerprint <code className="break-all">{fingerprint(data.fingerprint)}</code></p>}
    </div>
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-56 flex-1">Laptop Wi-Fi interface
        <select className={field} value={address ? keyOf(address) : ''} disabled={busy || selected?.editable === false}
          onChange={event => setChoice(event.target.value)}>
          {!address && <option value="">No supported Wi-Fi address detected</option>}
          {data.interfaces.map(row => <option key={keyOf(row)} value={keyOf(row)}>{row.name} · {row.ip}</option>)}
        </select>
      </label>
      <button className={button} type="button" disabled={busy || !address || selected?.editable === false}
        onClick={() => act(() => request('/interface', { method: 'POST', body: { name: address.name, ip: address.ip } }))}>Enable selected address</button>
      {selected?.editable && <button className={button} type="button" disabled={busy}
        onClick={() => act(() => request('/interface', { method: 'DELETE' }))}>Turn off pairing</button>}
    </div>
    {selected?.editable === false && <p>The account that enabled this interface can change it.</p>}
    {!offer && <button className={button} type="button" disabled={busy || data.state !== 'available'}
      onClick={() => act(async () => { setTransfer(await request('/offers', { method: 'POST' })); setCode('') })}>Pair Android device</button>}
    {offer && <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] p-4">
      <p>Account <strong>{account}</strong> · Expires {time(offer.expires)}</p>
      {offer.state === 'open' ? (openId && displayedId === openId ? <>
        <p>Scan the code from Android Profile. Compare the laptop fingerprint on both screens.</p>
        {transfer.qr ? <img className="h-auto w-[480px] max-w-full rounded-md bg-white" alt="One-time Wi-Fi pairing QR code" src={transfer.qr}
          onError={() => setTransfer(current => current?.offer.id === openId ? { ...current, qr: null } : current)} />
          : <p role="alert">The QR code could not be displayed. Enter the manual code on Android.</p>}
        <label className="block">Manual pairing code for {transfer.address}:{transfer.port}
          <textarea readOnly rows={2} className={field + ' font-mono'} value={transfer.manual} spellCheck={false} autoComplete="off" />
        </label>
        <button className={button} type="button" disabled={busy}
          onClick={() => act(() => navigator.clipboard.writeText(transfer.manual))}>Copy manual code</button>
      </> : <p>{openId ? 'Loading pairing code…' : 'Pairing offer expired.'}</p>) : <>
        <p>Requested by <strong>{offer.deviceName}</strong> · {time(offer.requestedAt || offer.created)}</p>
        <p>Device fingerprint <code className="break-all">{fingerprint(offer.identity)}</code></p>
        <p>Android profile <code className="break-all">{offer.profile}</code></p>
        {offer.state === 'awaiting' ? <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault()
          void act(() => request('/offers/' + offer.id + '/approve', { method: 'POST', body: { code, claim: offer.claim } }))
        }}>
          <label>Six-digit code shown on Android
            <input className={field} value={code} onChange={event => setCode(event.target.value)} maxLength={6}
              inputMode="numeric" required pattern="[0-9]{6}" autoComplete="off" />
          </label>
          <button type="submit" className={button} disabled={busy}>Approve this device</button>
        </form> : <p>Approved. Waiting for Android to authenticate with its certificate.</p>}
      </>}
      <button className={button} type="button" disabled={busy}
        onClick={() => act(() => request('/offers/' + offer.id, { method: 'DELETE' }))}>{offer.state === 'awaiting' ? 'Reject request' : 'Cancel pairing'}</button>
    </div>}
    {data.devices.length > 0 && <ul className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)]">
      {data.devices.map(device => <li className="flex flex-wrap items-center justify-between gap-3 p-3" key={device.id}>
        <div>
          <p><strong>{device.name}</strong> · {device.revoked ? 'Revoked' : !device.paired ? 'Awaiting authentication' : device.expires <= Date.now() ? 'Certificate expired' : 'Paired'}</p>
          <code className="break-all">{fingerprint(device.identity)}</code>
          <p>Paired {time(device.paired)} · Last seen {time(device.last_seen)}</p>
        </div>
        {!device.revoked && <button className={button} type="button" disabled={busy}
          onClick={() => {
            if (window.confirm('Revoke Wi-Fi access for ' + device.name + '?')) void act(() =>
              request('/devices/' + device.id, { method: 'DELETE' }))
          }}>Revoke device</button>}
      </li>)}
    </ul>}
    {notice && <p role="status">{notice}</p>}
  </div>
}
