const { createHash } = require('node:crypto')
const { crc32 } = require('node:zlib')

const LIMIT = 8 * 1024 * 1024
const MAX_ROWS = 20000
const MAX_LINE = 64 * 1024
const NAMES = ['manifest.json', 'records.ndjson']
const TYPES = ['habit', 'completion', 'link', 'goal', 'challenge', 'xp', 'milestone', 'delete']
const KINDS = ['Related', 'Supports', 'Paired']
const AWARDS = /^(level|tracked-completions|goal-target|challenge-complete|habit-(7|30)|streak-(3|7|14|30|100))$/
const datePattern = /^\d{4}-\d{2}-\d{2}$/
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fail = (message) => { throw Object.assign(new Error(message), { status: 400 }) }
function verify(ok, message) { if (!ok) fail(message) }

function json(text) {
  // Detect duplicate names before JSON.parse discards them. JSON.parse still checks grammar.
  const stack = []
  for (const match of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:]/g)) {
    const token = match[0]
    if (token === '{' || token === '[') {
      stack.push(token === '{' ? new Set() : null)
      verify(stack.length <= 16, 'Backup JSON is nested too deeply.')
    } else if (token === '}' || token === ']') {
      stack.pop()
    } else if (token.startsWith('"') && stack.at(-1) && /^\s*:/.test(text.slice(match.index + token.length))) {
      let name
      try { name = JSON.parse(token) } catch { fail('Invalid backup JSON.') }
      verify(!stack.at(-1).has(name), 'Duplicate name in backup JSON.')
      stack.at(-1).add(name)
    }
  }
  try { return JSON.parse(text) } catch { fail('Invalid backup JSON.') }
}

function zip(parts) {
  let offset = 0
  const local = []
  const directory = []
  for (const [index, data] of parts.entries()) {
    const name = Buffer.from(NAMES[index])
    const crc = crc32(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(33, 12) // DOS date 1980-01-01
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50)
    central.writeUInt16LE(20, 4)
    header.copy(central, 6, 4, 30)
    central.writeUInt32LE(offset, 42)
    local.push(header, name, data)
    directory.push(central, name)
    offset += header.length + name.length + data.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(2, 8)
  end.writeUInt16LE(2, 10)
  end.writeUInt32LE(directory.reduce((n, b) => n + b.length, 0), 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...directory, end])
}

function unzip(buffer) {
  verify(Buffer.isBuffer(buffer) && buffer.length <= LIMIT && buffer.length >= 22, 'Invalid or oversized Habitline archive.')
  const end = buffer.length - 22
  const u16 = (i) => buffer.readUInt16LE(i)
  const u32 = (i) => buffer.readUInt32LE(i)
  verify(u32(end) === 0x06054b50 && !u32(end + 4) && u16(end + 8) === 2 && u16(end + 10) === 2 && !u16(end + 20), 'Invalid backup ZIP directory.')
  const origin = u32(end + 16)
  verify(origin + u32(end + 12) === end, 'Invalid backup ZIP length.')
  let central = origin
  let local = 0
  const parts = []
  for (const name of NAMES) {
    const expected = Buffer.from(name)
    verify(central + 46 + expected.length <= end && local + 30 + expected.length <= origin, 'Truncated backup ZIP.')
    verify(u32(central) === 0x02014b50 && u32(local) === 0x04034b50 && u32(central + 42) === local, 'Invalid backup ZIP header.')
    verify(u16(central + 8) === 0 && u16(local + 6) === 0 && u16(central + 10) === 0 && u16(local + 8) === 0, 'Only stored, unencrypted backup entries are supported.')
    verify(u16(central + 28) === expected.length && u16(local + 26) === expected.length &&
      u16(central + 30) === 0 && u16(central + 32) === 0 && u16(central + 34) === 0 && u16(local + 28) === 0 &&
      buffer.subarray(central + 46, central + 46 + expected.length).equals(expected) &&
      buffer.subarray(local + 30, local + 30 + expected.length).equals(expected), 'Unexpected backup ZIP entry.')
    const size = u32(central + 24)
    const start = local + 30 + expected.length
    verify(size <= origin - start && size === u32(central + 20) && size === u32(local + 18) && size === u32(local + 22), 'Invalid backup entry length.')
    const data = buffer.subarray(start, start + size)
    verify(u32(central + 16) === u32(local + 14) && crc32(data) === u32(local + 14), 'Backup entry checksum differs.')
    parts.push(data)
    local = start + size
    central += 46 + expected.length
  }
  verify(local === origin && central === end, 'Unexpected backup ZIP data.')
  return parts
}

const text = (v, n) => typeof v === 'string' && v.length <= n && !/[\u0000\uD800-\uDFFF]/u.test(v)
const nonblank = (v, n) => text(v, n) && v.trim() !== ''
const id = (v) => typeof v === 'string' && idPattern.test(v)
const date = (v) => typeof v === 'string' && datePattern.test(v) && v.slice(0,4) !== '0000' &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v
const instant = (v) => typeof v === 'string' && instantPattern.test(v) && date(v.slice(0, 10)) &&
  Number.isFinite(Date.parse(v)) && Number(v.slice(11,13)) < 24 && (v.endsWith('Z') ||
    Number(v.slice(-5,-3)) * 60 + Number(v.slice(-2)) <= 18 * 60)
const nullable = (check) => (v) => v === null || check(v)
const integer = (lo, hi) => (v) => Number.isInteger(v) && v >= lo && v <= hi
const points = (v) => Number.isFinite(v) && v >= 0 && v <= 1000000
const enumOf = (...values) => (v) => values.includes(v)
const boolean = (v) => typeof v === 'boolean'
const list = (test, min, max) => (v) => Array.isArray(v) && v.length >= min && v.length <= max && v.every(test)
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
const fields = (shape, value) => object(value) && Object.keys(shape).length === Object.keys(value).length &&
  Object.entries(shape).every(([key, test]) => Object.hasOwn(value, key) && test(value[key]))
const origin = (v) => fields({ platform: enumOf('android', 'laptop'), installation: id, profile: id }, v)
const originOf = ({ platform, installation, profile }) => ({ platform, installation, profile })
const range = (v) => v.end === null || v.end >= v.start
const unique = (items) => new Set(items).size === items.length
const dayMask = integer(1, 127)
function validReminderTimes(value) {
  if (typeof value !== 'string') return false
  const times = value.split(',')
  return times.length <= 10 && new Set(times).size === times.length &&
    times.every(time => /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(time))
}

const revision = (v) => {
  const limit = v?.frequency === 'weekly_count' ? 7 : v?.frequency === 'monthly_count' ? 31 : null
  return fields({
    id, from: nullable(date), start: date, days: dayMask,
    frequency: enumOf('daily', 'weekly', 'weekly_count', 'monthly_count'), points, archived: boolean,
    ...(limit === null ? {} : { target: integer(1, limit) }),
  }, v) && (v.frequency === 'weekly' || v.days === 127)
}
const commonTarget = {
  id, title: (v) => nonblank(v, 120), target: integer(1, 1000000), start: date, archivedOn: nullable(date),
}
const SHAPES = {
  habit: { id, name: (v) => nonblank(v, 512), description: (v) => text(v, 2000), category: (v) => nonblank(v, 60),
    icon: nullable((v) => text(v, 128)), priority: enumOf('low', 'medium', 'high'), difficulty: nullable((v) => text(v, 120)),
    habitType: nullable((v) => nonblank(v, 32)), createdAt: instant, updatedAt: nullable(instant),
    reward: integer(0, 100), reminderTime: nullable(validReminderTimes), reminderDays: nullable(dayMask), revisions: list(revision, 1, 1024) },
  completion: { id, habit: id, day: date, at: nullable(instant), points: nullable(points), xp: nullable(integer(0, 100)) },
  link: { id, first: id, second: id, kind: enumOf(...KINDS), createdAt: nullable(instant) },
  goal: { ...commonTarget, description: (v) => text(v, 2000), end: nullable(date), habits: list(id, 0, 200), createdAt: nullable(instant) },
  challenge: { ...commonTarget, description: (v) => text(v, 1000), end: date, habits: list(id, 0, 50), mode: enumOf('count', 'streak') },
  xp: { completion: id, habit: id, day: date, kind: enumOf('award', 'reverse'), amount: integer(-100, 100), at: instant },
  milestone: { kind: (v) => typeof v === 'string' && AWARDS.test(v), subject: id,
    title: (v) => text(v, 256), description: (v) => text(v, 2048), day: date },
  delete: { entity: enumOf('habit', 'completion', 'link', 'goal', 'challenge'), id, at: instant },
}

const key = ({ type, data: d }) => type + '/' + (
  type === 'xp' ? d.completion + '/' + d.kind :
    type === 'milestone' ? d.kind + '/' + d.subject :
      type === 'delete' ? d.entity + '/' + d.id : d.id
)
const logicalKey = ({ type, data: d }) => type === 'completion' ? 'completion/' + d.habit + '/' + d.day :
  type === 'link' ? 'link/' + [d.first,d.second].sort().join('/') : key({ type, data: d })
const counts = (records) => Object.fromEntries(TYPES.map(type => [type, records.filter(row => row.type === type).length]))

function validEvolution(versions) {
  const shape = { id, from: date, name: v => nonblank(v, 120), unit: v => nonblank(v, 40),
    quantity: v => typeof v === 'string' && /^(0|[1-9][0-9]{0,6})([.][0-9]{1,3})?$/.test(v) && Number(v) > 0,
    note: v => text(v, 240) }
  return Array.isArray(versions) && versions.length >= 1 && versions.length <= 100 &&
    versions.every((v, i) => fields(shape, v) && (!i || versions[i-1].from < v.from)) &&
    unique(versions.map(v => v.id))
}

function validateRecord(row) {
  const shape = { type: enumOf(...TYPES), data: object }
  if (row && Object.hasOwn(row, 'origin')) shape.origin = origin
  verify(fields(shape, row), 'Invalid backup record.')
  const recordShape = { ...SHAPES[row.type] }
  if (row.type === 'habit' && Object.hasOwn(row.data, 'evolution')) recordShape.evolution = validEvolution
  if (row.type === 'completion' && Object.hasOwn(row.data, 'targetVersion')) recordShape.targetVersion = id
  verify(fields(recordShape, row.data), 'Invalid backup record fields.')
}

function validateRecords(records, index) {
  let count = 0
  for (const row of records()) {
    verify(++count <= MAX_ROWS, 'Backup contains too many records.')
    validateRecord(row)
    const { type, data: d } = row
    verify(index.add(row), 'Duplicate backup record or occurrence.')
    if (type === 'habit') {
      verify(d.reminderTime !== null || d.reminderDays === null, 'Backup contains days for a disabled reminder.')
      for (const [i, item] of d.revisions.entries()) {
        verify(index.revision(item.id) && (!i || item.from !== null && item.from > (d.revisions[i-1].from ?? '')),
          'Duplicate or unordered schedule revisions.')
      }
    }
    if (type === 'goal' || type === 'challenge') {
      verify(range(d) && unique(d.habits) && d.habits.every((habit, i) => i === 0 || habit > d.habits[i-1]), 'Invalid target dates or duplicate links.')
      if (type === 'challenge') {
        verify(d.target <= 10000 && (d.mode !== 'streak' || d.habits.length <= 1) &&
          (Date.parse(d.end) - Date.parse(d.start)) / 86400000 <= 366, 'Invalid personal challenge.')
      }
    }
  }
  const hasHabit = (habit) => !!index.get('habit/' + habit)
  for (const { type, data: d } of records()) {
    if (type === 'completion') {
      const award = index.get('xp/' + d.id + '/award')
      if (d.targetVersion) verify(index.get('habit/' + d.habit)?.evolution?.filter(v => v.from <= d.day).at(-1)?.id === d.targetVersion,
        'Completion references an invalid target version.')
      verify(hasHabit(d.habit) && d.xp === (award?.amount ?? null) && !index.get('xp/' + d.id + '/reverse'),
        'Completion has an invalid habit or XP lifecycle.')
    }
    if (type === 'link') verify(d.first < d.second && hasHabit(d.first) && hasHabit(d.second), 'Invalid habit relationship.')
    if (type === 'goal' || type === 'challenge') verify(d.habits.every(hasHabit), 'Target references a missing habit.')
    if (type === 'xp') {
      const mark = index.get('completion/' + d.completion)
      const award = index.get('xp/' + d.completion + '/award')
      const reversal = index.get('xp/' + d.completion + '/reverse')
      if (d.kind === 'award') verify(d.amount >= 0 && Boolean(mark || reversal), 'An XP award has no completion or reversal.')
      if (d.kind === 'reverse') {
        verify(award && !mark && award.habit === d.habit && award.day === d.day && award.amount === -d.amount,
          'XP reversal does not match its original award.')
      }
      if (mark) verify(mark.habit === d.habit && mark.day === d.day, 'XP award belongs to a different occurrence.')
    }
    if (type === 'delete') verify(!index.get(d.entity + '/' + d.id), 'Backup contains a live and deleted record with the same ID.')
  }
}

function validate(records) {
  verify(Array.isArray(records) && records.length <= MAX_ROWS, 'Backup contains too many records.')
  const index = new Map(), logical = new Set(), revisions = new Set()
  validateRecords(() => records, {
    add(row) {
      if (index.has(key(row)) || logical.has(logicalKey(row))) return false
      index.set(key(row),row.data)
      logical.add(logicalKey(row))
      return true
    },
    revision(id) {
      if (revisions.has(id)) return false
      revisions.add(id)
      return true
    },
    get: key => index.get(key)
  })
  return records
}

function pack(source, records, exportedAt = new Date().toISOString()) {
  validate(records)
  let size = 0
  const lines = records.map(row => {
    const line = Buffer.from(JSON.stringify(row) + '\n')
    size += line.length
    verify(line.length <= MAX_LINE && size <= LIMIT, 'This backup exceeds the archive record or size limit.')
    return line
  })
  const rows = Buffer.concat(lines, size)
  const manifest = { format: 'habitline-backup', version: 1, source, exportedAt, records: counts(records),
    bytes: rows.length, sha256: hash(rows) }
  const archive = zip([Buffer.from(JSON.stringify(manifest)), rows])
  verify(archive.length <= LIMIT, 'This backup exceeds the 8 MiB archive limit.')
  return archive
}

function readArchive(archive) {
  const [header, rows] = unzip(archive)
  verify(header.length <= 8192, 'Backup manifest is too large.')
  const decode = bytes => {
    try { return decoder.decode(bytes) } catch { fail('Backup must use valid UTF-8.') }
  }
  const manifest = json(decode(header))
  verify(manifest?.format === 'habitline-backup' && manifest.version === 1, 'Unsupported Habitline backup format or version.')
  verify(fields({ format: enumOf('habitline-backup'), version: enumOf(1), exportedAt: instant,
    source: (s) => fields({ platform: enumOf('android', 'laptop'), app: (v) => nonblank(v,64),
      schema: (v) => nonblank(v,120), installation: id, profile: id, xpStep: integer(1,100000) }, s),
    records: (n) => fields(Object.fromEntries(TYPES.map(type => [type, integer(0, MAX_ROWS)])), n),
    bytes: integer(0,LIMIT), sha256: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) }, manifest), 'Invalid backup manifest.')
  verify(manifest.bytes === rows.length && manifest.sha256 === hash(rows), 'Backup data SHA-256 differs.')
  verify(!rows.length || rows.at(-1) === 10, 'Backup records have an incomplete final line.')
  function* records() {
    const actual = counts([])
    let count = 0
    for (let start = 0; start < rows.length;) {
      const end = rows.indexOf(10,start)
      verify(++count <= MAX_ROWS && end - start <= MAX_LINE, 'Backup contains oversized records.')
      const row = json(decode(rows.subarray(start,end)))
      validateRecord(row)
      actual[row.type]++
      yield row
      start = end + 1
    }
    verify(TYPES.every(type => actual[type] === manifest.records[type]), 'Backup record counts differ.')
  }
  return { manifest, records }
}

function unpack(archive) {
  const { manifest, records } = readArchive(archive)
  return { manifest, records: validate([...records()]) }
}

function normalized(value) {
  if (Array.isArray(value)) return value.map(normalized)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, normalized(value[k])]))
  return value
}
const equivalent = (a, b) => JSON.stringify(normalized(a)) === JSON.stringify(normalized(b))
module.exports = { validReminderTimes, validEvolution, LIMIT, MAX_LINE, MAX_ROWS, AWARDS, TYPES, counts, pack, unpack, readArchive, zip, hash, key, logicalKey,
  validate, validateRecord, validateRecords, normalized, equivalent, fail, originOf, parseStrictJson: json }
