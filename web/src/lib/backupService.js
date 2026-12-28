import { api, API_BASE } from './api'

const MIME = 'application/vnd.habitline.backup+zip'
const MAX_ARCHIVE = 8 * 1024 * 1024

async function response(path, options = {}) {
  let result
  try {
    result = await fetch(API_BASE + '/backup/' + path, {
      ...options, headers: { 'X-Habitline-Request': '1', ...options.headers },
    })
  } catch {
    throw new Error('Could not reach the Habitline server.')
  }
  if (!result.ok) {
    const body = await result.json().catch(() => null)
    throw new Error(body?.error || 'The local database could not finish the backup request.')
  }
  return result
}

export async function downloadBackup(recovery = false) {
  const result = await response(recovery ? 'recovery' : 'export')
  const url = URL.createObjectURL(await result.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = 'habitline-' + (recovery ? 'recovery' : 'backup') + '-' + new Date().toISOString().slice(0, 10) + '.habitline'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function previewBackup(file) {
  if (file.size > MAX_ARCHIVE) throw new Error('This backup exceeds the 8 MiB limit.')
  if (file.name.toLowerCase().endsWith('.json')) {
    let data
    try { data = JSON.parse(await file.text()) }
    catch { throw new Error('That file is not valid JSON.') }
    if (data?.app !== 'habitline' || data.schemaVersion !== 2 || !Array.isArray(data.habits) ||
      ![data.completions ?? [], data.relationships ?? []].every(Array.isArray)) {
      throw new Error('Choose a .habitline file or a legacy Habitline version 2 JSON backup.')
    }
    const payload = { habits: data.habits, completions: data.completions ?? [], relationships: data.relationships ?? [] }
    const records = Object.values(payload).reduce((n, rows) => n + rows.length, 0)
    return { legacy: true, payload, records }
  }
  const result = await response('preview', { method: 'POST', headers: { 'Content-Type': MIME }, body: file })
  return { file, preview: await result.json() }
}

export async function applyBackup(selection, replace) {
  if (selection.legacy) {
    const data = await api('/data/import', { method: 'POST', body: selection.payload })
    return { added: data.habitsImported + data.completionsImported, mode: 'legacy' }
  }
  const result = await response('apply?mode=' + (replace ? 'replace' : 'merge'), {
    method: 'POST',
    headers: { 'Content-Type': MIME, 'X-Habitline-Backup-Preview': selection.preview.token },
    body: selection.file,
  })
  return result.json()
}

export async function resetAllData() {
  await api('/data', { method: 'DELETE' })
}
