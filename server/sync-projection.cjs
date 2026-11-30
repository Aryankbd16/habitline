const { key, equivalent } = require('./portable-archive.cjs')
const { operation } = require('./sync-protocol.cjs')

function snapshotUnits(snapshot) {
  const units = new Map(), ledger = new Map()
  let unsupported = snapshot.sharedChallenges + snapshot.omittedMilestones.length
  for (const row of snapshot.records) {
    if (row.type === 'xp') {
      const list = ledger.get(row.data.completion) ?? []
      list.push(row)
      ledger.set(row.data.completion, list)
      continue
    }
    const { type, data, origin } = row
    const deletion = type === 'delete'
    const entity = deletion ? data.entity : type
    const id = deletion ? data.id : key(row).slice(entity.length + 1)
    const record = deletion ? null : { type, data: type === 'habit' ?
      { ...data, reminderTime: null, reminderDays: null, updatedAt: null } : data, ...(origin ? { origin } : {}) }
    if (units.has(entity + '/' + id)) unsupported++
    if (deletion && units.get(entity + '/' + id)?.record) continue
    units.set(entity + '/' + id, { entity, id, record, ledger: [],
      ...(deletion ? { at: data.at } : {}) })
  }
  for (const [id, rows] of ledger) {
    const existing = units.get('completion/' + id)
    if (!existing && !rows.some(row => row.data.kind === 'reverse')) { unsupported++; continue }
    const unit = existing ?? { entity: 'completion', id, record: null, at: rows.find(row => row.data.kind === 'reverse').data.at }
    unit.ledger = [...rows].sort((a, b) => a.data.kind.localeCompare(b.data.kind))
    units.set('completion/' + id, unit)
  }
  const invalid = new Set(snapshot.unsupported ?? [])
  for (const [id, unit] of units) {
    try {
      operation({ ...unit, operationId: '00000000-0000-4000-8000-000000000000',
        base: 0, baseOperationId: null, at: unit.at ?? '2000-01-01T00:00:00Z',
        schema: 1, kind: unit.record ? 'create' : 'delete' })
    } catch { invalid.add(id) }
    if (unit.entity === 'completion' && unit.record?.data.points === null) invalid.add(id)
  }
  for (const [id, unit] of units) {
    const data = unit.record?.data
    if (!data) continue
    const parents = unit.entity === 'completion' ? [data.habit] : unit.entity === 'link' ?
      [data.first, data.second] : data.habits ?? []
    if (parents.some(parent => invalid.has('habit/' + parent) || !units.get('habit/' + parent)?.record)) invalid.add(id)
  }
  for (const id of invalid) units.delete(id)
  return { units, invalid, unsupported: unsupported + invalid.size }
}

const archived = unit => unit?.entity === 'habit' ? unit.record?.data.revisions.at(-1).archived :
  !!unit?.record?.data.archivedOn

function diffUnits(before, after) {
  const changes = []
  for (const [id, unit] of after.units) {
    const previous = before.units.get(id)
    if (equivalent(previous, unit)) continue
    const kind = !unit.record ? 'delete' : !previous?.record ? 'create' :
      archived(previous) === archived(unit) ? 'update' : archived(unit) ? 'archive' : 'restore'
    changes.push({ ...unit, kind })
  }
  for (const [id, unit] of before.units) {
    if (unit.record && unit.entity !== 'milestone' && !after.units.has(id) && !after.invalid?.has(id)) {
      changes.push({ entity: unit.entity, id: unit.id, record: null, ledger: [], kind: 'delete' })
    }
  }
  const rank = change => change.entity === 'habit' ? change.kind === 'delete' ? 2 : 0 : 1
  return changes.sort((a, b) => rank(a) - rank(b))
}

function samePayload(a, b) {
  if (a.entity === 'milestone') return equivalent(a.record, b.record)
  return equivalent(a.record?.data, b.record?.data) &&
    equivalent(a.ledger.map(row => row.data), b.ledger.map(row => row.data))
}

module.exports = { snapshotUnits, diffUnits, samePayload }
