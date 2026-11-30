const { createHash } = require('node:crypto')
const { key, normalized, validateRecord } = require('./portable-archive.cjs')

const VERSION = 1
const MAX_OPERATIONS = 16
const MAX_FRAME = 256 * 1024
const MAX_OPERATION = 64 * 1024
const ENTITIES = new Set(['habit', 'completion', 'link', 'goal', 'challenge', 'milestone'])
const DELETABLE = new Set(['habit', 'completion', 'link', 'goal', 'challenge'])
const OPERATIONS = new Set(['create', 'update', 'archive', 'restore', 'delete'])
const ARCHIVABLE = new Set(['habit', 'goal', 'challenge'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

function fail(code, status = 400) {
  throw Object.assign(new Error(code), { code, status })
}

function exact(object, names) {
  return object !== null && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === names.length && names.every(name => Object.hasOwn(object, name))
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value)
}

function instant(value) {
  return matches(STAMP, value) && Number.isFinite(Date.parse(value)) &&
    value.substring(0, 19) === new Date(value).toISOString().substring(0, 19) && !value.startsWith('0000')
}

function appendable(operation) {
  const { entity, kind, record } = operation
  if (!ARCHIVABLE.has(entity)) return kind !== 'archive' && kind !== 'restore'
  if (kind !== 'archive' && kind !== 'restore') return true
  const archived = entity === 'habit' ? record.data.revisions.at(-1).archived : record.data.archivedOn !== null
  return archived === (kind === 'archive')
}

function validateLifecycle(operation) {
  const { id, record, ledger } = operation
  if (ledger.length > 2 || !ledger.every(row => row.type === 'xp' && row.data.completion === id) ||
      (ledger.length === 2 && (ledger[0].data.kind !== 'award' || ledger[1].data.kind !== 'reverse'))) fail('invalid_ledger')
  const [award, reversal] = ledger.map(row => row.data)
  if (award && (award.kind !== 'award' || award.amount < 0)) fail('invalid_ledger')
  if (!record) {
    if (award && (!reversal || reversal.amount !== -award.amount ||
      reversal.habit !== award.habit || reversal.day !== award.day)) fail('invalid_ledger')
    return
  }
  const d = record.data
  if (reversal || d.xp !== (award?.amount ?? null) ||
      (award && (award.habit !== d.habit || award.day !== d.day))) fail('invalid_ledger')
}

function operation(input) {
  if (!exact(input, ['operationId', 'entity', 'id', 'kind', 'base', 'baseOperationId', 'at', 'schema', 'record', 'ledger']) ||
      !matches(UUID, input.operationId) || !ENTITIES.has(input.entity) || !OPERATIONS.has(input.kind) ||
      !Number.isSafeInteger(input.base) || input.base < 0 || !instant(input.at) ||
      (input.base === 0 ? input.baseOperationId !== null : !matches(UUID, input.baseOperationId)) ||
      !matches(input.entity === 'milestone' ? /^[a-z0-9-]+\/[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/ : ID, input.id) ||
      !Array.isArray(input.ledger) || input.ledger.length > 2) fail('invalid_operation')
  if (input.schema !== VERSION) fail('unsupported_payload_schema', 409)
  const { entity, id, kind, record, ledger } = input
  if (entity === 'milestone' && kind !== 'create') fail('immutable_entity')
  if (kind === 'delete' ? record !== null || !DELETABLE.has(entity) : !record || record.type !== entity) fail('invalid_operation')
  if (entity !== 'completion' && ledger.length !== 0) fail('invalid_ledger')
  try {
    if (record !== null) validateRecord(record)
    ledger.forEach(validateRecord)
  } catch {
    fail('invalid_record')
  }
  if (record && key(record) !== entity + '/' + id) fail('entity_identity_mismatch')
  if (record && !appendable(input)) fail('invalid_archive_operation')
  if (entity === 'completion') validateLifecycle(input)
  if (entity === 'completion' && record?.data.points === null) fail('unsupported_completion_points')
  if (entity === 'habit' && record) {
    const { reminderTime, reminderDays, revisions } = record.data
    const ids = new Set(revisions.map(row => row.id))
    if (reminderTime !== null || reminderDays !== null || ids.size !== revisions.length ||
        revisions.some((row, index) => index > 0 &&
          (!row.from || row.from <= (revisions[index - 1].from ?? '0001-01-01')))) fail('invalid_schedule')
  }
  if (entity === 'link' && record && record.data.first >= record.data.second) fail('invalid_relationship')
  if ((entity === 'goal' || entity === 'challenge') && record) {
    const { start, end, habits, mode, target } = record.data
    if ((end !== null && end < start) || habits.some((habit, index) => index > 0 && habit <= habits[index - 1]) ||
        (entity === 'challenge' && (target > 10000 || (mode === 'streak' && habits.length > 1) ||
          Date.parse(end) - Date.parse(start) > 366 * 86400000))) fail('invalid_target')
  }
  const serialized = JSON.stringify(normalized(input))
  if (Buffer.byteLength(serialized) > MAX_OPERATION) fail('operation_too_large', 413)
  return { value: input, serialized, digest: createHash('sha256').update(serialized).digest('hex') }
}

function frame(frame, names) {
  if (!exact(frame, ['version', ...names])) fail('invalid_frame')
  if (frame.version !== VERSION) fail('unsupported_sync_version', 409)
}

function batch(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OPERATIONS) fail('invalid_batch_size')
  const result = value.map(operation)
  if (new Set(result.map(entry => entry.value.operationId)).size !== result.length) fail('duplicate_operation_id')
  if (result.reduce((size, entry) => size + Buffer.byteLength(entry.serialized), 0) > MAX_FRAME) fail('frame_too_large', 413)
  return result
}

module.exports = { VERSION, MAX_FRAME, MAX_OPERATION, MAX_OPERATIONS, UUID, fail, matches, operation, frame, batch }
