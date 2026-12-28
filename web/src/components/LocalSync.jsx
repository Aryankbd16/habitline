import { useEffect, useState } from 'react'
import { api } from '../lib/api'

export default function LocalSync() {
  const [devices, setDevices] = useState([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let active = true
    api('/sync', { sameOrigin: true }).then(
      result => { if (active) setDevices(result.devices) },
      error => { if (active) setMessage(error.message) },
    )
    return () => { active = false }
  }, [])

  async function load(device) {
    if (busy) return
    setBusy(true)
    setMessage('')
    try {
      const result = await api(device ? '/sync/' + encodeURIComponent(device) : '/sync',
        { method: device ? 'POST' : 'GET', sameOrigin: true })
      setDevices(result.devices)
      if (device) setMessage('Sync requested. Open Local Wi-Fi pairing from Profile on your Android phone to continue.')
    } catch (error) {
      setMessage(error.message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="space-y-3 text-sm">
    {devices.length === 0 && <p>Pair an Android phone to synchronize tracker data.</p>}
    {devices.map(device => <div key={device.id} className="space-y-1">
      <p className="font-semibold">{device.name}</p>
      <p>{device.initialized ? device.pending + ' laptop changes awaiting acknowledgment' : 'Initial review is required on Android'}</p>
      {device.lastSuccessAt && <p>Last sync {new Date(device.lastSuccessAt).toLocaleString()}</p>}
      {device.conflicts > 0 && <p>{device.conflicts} conflicts. Review the retained versions on Android.</p>}
      {device.requested === 1 && <p>Waiting for Android to connect.</p>}
      <button type="button" className="font-bold underline disabled:opacity-50" disabled={busy} onClick={() => load(device.id)}>Sync Now</button>
    </div>)}
    <button type="button" className="underline disabled:opacity-50" disabled={busy} onClick={() => load()}>Refresh sync status</button>
    {message && <p role="status">{message}</p>}
  </div>
}
