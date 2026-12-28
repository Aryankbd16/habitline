const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')
const { samePayload } = require('./sync-projection.cjs')
const { VERSION, MAX_FRAME, MAX_OPERATIONS, fail, matches, operation, frame, batch } = require('./sync-protocol.cjs')

function migrateSyncStore(db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_installation (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        schema_version INTEGER NOT NULL,
        generation TEXT NOT NULL,
        cursor_key BLOB NOT NULL
      )
    `)
    const saved = db.prepare('SELECT schema_version FROM sync_installation WHERE singleton=1').get()
    if (saved) {
      if (saved.schema_version !== 1) throw new Error('Unsupported synchronization storage version')
      return
    }
    db.exec(`
      CREATE TABLE sync_stream (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL REFERENCES users(id),
        operation_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0),
        origin_device TEXT,
        payload TEXT NOT NULL,
        UNIQUE(account,operation_id),
        UNIQUE(account,entity,entity_id,revision),
        UNIQUE(account,sequence)
      );
      CREATE TABLE sync_heads (
        account TEXT NOT NULL,
        entity TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        PRIMARY KEY(account,entity,entity_id),
        FOREIGN KEY(account,sequence) REFERENCES sync_stream(account,sequence)
      );
      CREATE TABLE sync_sessions (
        account TEXT NOT NULL REFERENCES users(id),
        device TEXT NOT NULL REFERENCES pairing_devices(id),
        session TEXT NOT NULL UNIQUE,
        acknowledged INTEGER NOT NULL DEFAULT 0 CHECK(acknowledged>=0),
        last_success_at TEXT,
        PRIMARY KEY(account,device)
      );
      CREATE TABLE sync_receipts (
        account TEXT NOT NULL,
        device TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('applied','equivalent','conflict')),
        sequence INTEGER,
        PRIMARY KEY(account,device,operation_id),
        FOREIGN KEY(account,device) REFERENCES sync_sessions(account,device),
        FOREIGN KEY(account,sequence) REFERENCES sync_stream(account,sequence)
      );
      CREATE TABLE sync_conflicts (
        account TEXT NOT NULL,
        device TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        candidate TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(account,device,operation_id),
        FOREIGN KEY(account,device,operation_id) REFERENCES sync_receipts(account,device,operation_id)
      )
    `)
    db.prepare('INSERT INTO sync_installation VALUES (1,1,?,?)').run(randomUUID(), randomBytes(32))
  }).immediate()
  db.exec(`CREATE TABLE IF NOT EXISTS sync_requests (
    account TEXT NOT NULL REFERENCES users(id), device TEXT NOT NULL REFERENCES pairing_devices(id),
    requested INTEGER NOT NULL, PRIMARY KEY(account,device)
  );
  CREATE TABLE IF NOT EXISTS sync_schedule_ids (
    account TEXT NOT NULL REFERENCES users(id), revision_id TEXT NOT NULL, habit TEXT NOT NULL,
    PRIMARY KEY(account,revision_id)
  );
  CREATE TABLE IF NOT EXISTS sync_resolutions (
    account TEXT NOT NULL, device TEXT NOT NULL, operation_id TEXT NOT NULL,
    authority TEXT NOT NULL, resolved_at TEXT NOT NULL,
    PRIMARY KEY(account,device,operation_id),
    FOREIGN KEY(account,device,operation_id) REFERENCES sync_conflicts(account,device,operation_id)
  )`)
}

function syncStore(db, { apply, clock = Date.now }) {
  migrateSyncStore(db)
  const { generation, cursor_key: cursorKey } = db.prepare('SELECT generation,cursor_key FROM sync_installation').get()
  const paired = db.prepare('SELECT id FROM pairing_devices WHERE account=? AND id=? AND paired IS NOT NULL AND revoked IS NULL')
  const session = db.prepare('SELECT * FROM sync_sessions WHERE account=? AND device=?')
  const insertSession = db.prepare('INSERT INTO sync_sessions(account,device,session) VALUES (?,?,?)')
  const restartSession = db.prepare('UPDATE sync_sessions SET session=?,acknowledged=0,last_success_at=NULL WHERE account=? AND device=?')
  const head = db.prepare(`
    SELECT s.* FROM sync_heads h JOIN sync_stream s ON s.account=h.account AND s.sequence=h.sequence
    WHERE h.account=? AND h.entity=? AND h.entity_id=?
  `)
  const insert = db.prepare(`
    INSERT INTO sync_stream(account,operation_id,entity,entity_id,revision,origin_device,payload)
    VALUES (?,?,?,?,?,?,?)
  `)
  const revisionOwner = db.prepare('SELECT habit FROM sync_schedule_ids WHERE account=? AND revision_id=?')
  const keepRevisionId = db.prepare('INSERT OR IGNORE INTO sync_schedule_ids VALUES(?,?,?)')
  const setHead = db.prepare(`
    INSERT INTO sync_heads VALUES (?,?,?,?)
    ON CONFLICT(account,entity,entity_id) DO UPDATE SET sequence=excluded.sequence
  `)
  const getReceipt = db.prepare('SELECT digest,outcome,sequence FROM sync_receipts WHERE account=? AND device=? AND operation_id=?')
  const addReceipt = db.prepare('INSERT INTO sync_receipts VALUES (?,?,?,?,?,?)')
  const addConflict = db.prepare('INSERT INTO sync_conflicts VALUES (?,?,?,?,?,?)')
  const page = db.prepare('SELECT * FROM sync_stream WHERE account=? AND sequence>? ORDER BY sequence LIMIT ?')
  const accountSequence = db.prepare('SELECT 1 FROM sync_stream WHERE account=? AND sequence=?')
  const pendingCount = db.prepare('SELECT count(*) AS count FROM sync_stream WHERE account=? AND sequence>?')
  const acceptedId = db.prepare('SELECT 1 FROM sync_stream WHERE account=? AND operation_id=?')
  const unresolved = `FROM sync_conflicts c LEFT JOIN sync_resolutions r
    ON r.account=c.account AND r.device=c.device AND r.operation_id=c.operation_id
    WHERE c.account=? AND c.device=? AND r.operation_id IS NULL`
  const conflictCount = db.prepare('SELECT count(*) AS count ' + unresolved)
  const nextConflict = db.prepare('SELECT c.rowid,c.reason,c.candidate ' + unresolved + ' ORDER BY c.rowid DESC LIMIT 1 OFFSET ?')
  const conflictById = db.prepare('SELECT c.rowid,c.candidate ' + unresolved + ' AND c.operation_id=?')
  const priorResolution = db.prepare('SELECT authority FROM sync_resolutions WHERE account=? AND device=? AND operation_id=?')
  const resolveSameRecord = db.prepare(`INSERT INTO sync_resolutions
    SELECT c.account,c.device,c.operation_id,?,? ${unresolved} AND c.rowid<=?
    AND json_extract(c.candidate,'$.entity')=? AND json_extract(c.candidate,'$.id')=?`)
  const advance = db.prepare('UPDATE sync_sessions SET acknowledged=?,last_success_at=? WHERE account=? AND device=?')
  const accountStarted = db.prepare('SELECT 1 FROM sync_sessions WHERE account=? LIMIT 1')
  const request = db.prepare('SELECT 1 FROM sync_requests WHERE account=? AND device=?')
  const queue = db.prepare('INSERT OR REPLACE INTO sync_requests VALUES(?,?,?)')
  const clearRequest = db.prepare('DELETE FROM sync_requests WHERE account=? AND device=?')
  const deviceOverview = `
    SELECT d.id,d.name,s.last_success_at AS lastSuccessAt,
      (SELECT count(*) FROM sync_stream WHERE account=d.account AND sequence>COALESCE(s.acknowledged,0)) AS pending,
      (SELECT count(*) FROM sync_conflicts c WHERE c.account=d.account AND c.device=d.id
        AND NOT EXISTS (SELECT 1 FROM sync_resolutions r WHERE r.account=c.account AND r.device=c.device AND r.operation_id=c.operation_id)) AS conflicts,
      s.session IS NOT NULL AS initialized,
      EXISTS(SELECT 1 FROM sync_requests r WHERE r.account=d.account AND r.device=d.id) AS requested
    FROM pairing_devices d LEFT JOIN sync_sessions s ON s.account=d.account AND s.device=d.id
    WHERE d.account=? AND d.paired IS NOT NULL AND d.revoked IS NULL
  `
  const now = () => new Date(clock()).toISOString()
  const applyMutation = db.transaction((identity, entry, prior) => {
    const op = entry.value
    const reason = apply(identity.account, op, prior, identity)
    if (reason !== null) {
      if (!matches(/^[a-z_]{1,48}$/, reason)) throw new Error('Synchronization adapter returned an invalid outcome')
      // An adapter can discover a conflict after doing provisional work.
      throw new MutationConflict(reason)
    }
    return append(identity.account, identity.device, entry, op.base + 1)
  })

  function authorized({ account, device }) {
    if (!paired.get(account, device)) fail('device_unavailable', 403)
  }

  function signature(state, sequence) {
    return createHmac('sha256', cursorKey)
      .update(JSON.stringify([VERSION, generation, state.account, state.device, state.session, sequence]))
      .digest('base64url')
  }

  function cursor(state, sequence) {
    return sequence + '.' + signature(state, sequence)
  }

  function cursorPosition(state, value) {
    if (!matches(/^(0|[1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$/, value)) fail('invalid_cursor')
    const [ordinal, mac] = value.split('.')
    const sequence = Number(ordinal)
    if (!Number.isSafeInteger(sequence) ||
        !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(state, sequence))) ||
        (sequence !== 0 && !accountSequence.get(state.account, sequence))) fail('invalid_cursor')
    if (sequence < state.acknowledged) fail('stale_cursor', 409)
    return sequence
  }

  function relationship(identity, input) {
    authorized(identity)
    if (input.generation !== generation) fail('sync_generation_changed', 409)
    const state = session.get(identity.account, identity.device)
    if (!state || input.session !== state.session) fail('initial_confirmation_required', 409)
    return state
  }

  function descriptor(state) {
    return { version: VERSION, generation, session: state.session, cursor: cursor(state, state.acknowledged),
      lastSuccessAt: state.last_success_at, conflicts: conflictCount.get(state.account, state.device).count }
  }

  function append(account, device, entry, revision) {
    const { operationId, entity, id, record } = entry.value
    if (entity === 'habit' && record) {
      for (const schedule of record.data.revisions) {
        const owner = revisionOwner.get(account,schedule.id)
        if (owner && owner.habit !== id) throw new MutationConflict('schedule_identity_conflict')
        keepRevisionId.run(account,schedule.id,id)
      }
    }
    const { lastInsertRowid } = insert.run(account, operationId, entity, id, revision, device, entry.serialized)
    setHead.run(account, entity, id, lastInsertRowid)
    return Number(lastInsertRowid)
  }

  function publicRow(row) {
    return { sequence: row.sequence, revision: row.revision, originDevice: row.origin_device, operation: JSON.parse(row.payload) }
  }

  function deletedHead(account, entity, id) {
    const current = head.get(account, entity, id)
    return current && JSON.parse(current.payload).kind === 'delete'
  }

  function historicalRow(row) {
    const entry = publicRow(row)
    const op = entry.operation
    if (!op.record) return entry
    const data = op.record.data
    const parents = op.entity === 'completion' ? [data.habit] : op.entity === 'link' ?
      [data.first, data.second] : data.habits ?? []
    if (deletedHead(row.account,op.entity,op.id) || parents.some(id => deletedHead(row.account,'habit',id))) {
      entry.suppressed = true
    }
    return entry
  }

  function push(identity, input) {
    frame(input, ['generation', 'session', 'operations'])
    const entries = batch(input.operations)
    return db.transaction(() => {
      const state = relationship(identity, input)
      const receipts = entries.map(entry => {
        const op = entry.value
        const args = [state.account, state.device, op.operationId]
        const previous = getReceipt.get(...args)
        if (previous) {
          if (previous.digest !== entry.digest) fail('operation_id_reused', 409)
          return { operationId: op.operationId, outcome: previous.outcome, sequence: previous.sequence }
        }
        if (acceptedId.get(state.account, op.operationId)) fail('operation_id_reused', 409)
        const current = head.get(state.account, op.entity, op.id)
        const authoritative = current && JSON.parse(current.payload)
        let outcome = 'conflict'
        let sequence = current?.sequence ?? null
        let reason
        const sameClaimOrigin = op.entity !== 'milestone' || op.record.origin || current?.origin_device === state.device
        if (authoritative && sameClaimOrigin && (authoritative.kind === 'delete') === (op.kind === 'delete') &&
            samePayload(authoritative, op)) {
          outcome = 'equivalent'
        } else if (authoritative?.kind === 'delete') reason = 'deleted'
        else if ((current?.revision ?? 0) !== op.base || (current?.operation_id ?? null) !== op.baseOperationId) reason = 'stale_base'
        else if (op.kind === 'create' && current) reason = 'already_exists'
        else if (op.kind !== 'create' && op.kind !== 'delete' && !current) reason = 'missing_record'
        else {
          try {
            sequence = applyMutation(identity, entry, authoritative)
            outcome = 'applied'
          } catch (error) {
            if (!(error instanceof MutationConflict)) throw error
            reason = error.message
          }
        }
        addReceipt.run(...args, entry.digest, outcome, sequence)
        if (outcome === 'conflict') addConflict.run(...args, reason, entry.serialized, now())
        return { operationId: op.operationId, outcome, sequence }
      })
      return { version: VERSION, generation, session: state.session, receipts }
    }).immediate()
  }

  return {
    active(account) { return !!accountStarted.get(account) },
    overview(account) { return db.prepare(deviceOverview).all(account) },
    request(identity) {
      authorized(identity)
      queue.run(identity.account,identity.device,clock())
    },
    requested(identity, input) {
      frame(input, [])
      authorized(identity)
      return { requested: !!request.get(identity.account,identity.device) }
    },
    conflicts(identity, input) {
      frame(input, ['generation','session','offset'])
      const state = relationship(identity, input)
      if (!Number.isSafeInteger(input.offset) || input.offset < 0) fail('invalid_frame')
      const row = nextConflict.get(state.account,state.device,input.offset)
      if (!row) return { conflict: null }
      const candidate = JSON.parse(row.candidate)
      const current = head.get(state.account,candidate.entity,candidate.id)
      return { conflict: { reason: row.reason, candidate, authority: current ? publicRow(current) : null,
        resolvable: !!current && ['habit','goal','challenge','link'].includes(candidate.entity) &&
          (candidate.kind !== 'delete' || JSON.parse(current.payload).kind === 'delete') } }
    },
    'conflict-ack': db.transaction((identity, input) => {
      frame(input, ['generation','session','operationId','authority'])
      const state = relationship(identity,input)
      if (typeof input.operationId !== 'string' || typeof input.authority !== 'string') fail('invalid_frame')
      const prior = priorResolution.get(state.account,state.device,input.operationId)
      if (prior) {
        if (prior.authority !== input.authority) fail('conflict_changed',409)
        return { resolved: true }
      }
      const row = conflictById.get(state.account,state.device,input.operationId)
      if (!row) fail('conflict_changed',409)
      const candidate = JSON.parse(row.candidate)
      const authority = head.get(state.account,candidate.entity,candidate.id)
      if (!authority || authority.operation_id !== input.authority ||
          (candidate.kind === 'delete' && JSON.parse(authority.payload).kind !== 'delete') ||
          !['habit','goal','challenge','link'].includes(candidate.entity)) fail('conflict_changed',409)
      resolveSameRecord.run(input.authority,now(),state.account,state.device,row.rowid,candidate.entity,candidate.id)
      return { resolved: true }
    }).immediate,
    // Call from initial promotion after validating the reviewed snapshots in the same transaction.
    openConfirmed(identity) {
      if (!db.inTransaction) throw new Error('Initial confirmation requires a database transaction')
      authorized(identity)
      const { account, device } = identity
      if (!session.get(account, device)) insertSession.run(account, device, randomUUID())
      return descriptor(session.get(account, device))
    },
    restartConfirmed(identity) {
      if (!db.inTransaction) throw new Error('Recovery confirmation requires a database transaction')
      authorized(identity)
      restartSession.run(randomUUID(), identity.account, identity.device)
      return descriptor(session.get(identity.account, identity.device))
    },
    status(identity, input) {
      frame(input, [])
      authorized(identity)
      const state = session.get(identity.account, identity.device)
      return state ? { ...descriptor(state), pendingRemote: pendingCount.get(state.account,state.acknowledged).count } :
        { version: VERSION, generation, initialConfirmationRequired: true }
    },
    // Domain writers must supply the matching mutation before committing their change.
    recordLocal(account, input) {
      if (!db.inTransaction) throw new Error('Synchronization journal requires a database transaction')
      const current = head.get(account, input.entity, input.id)
      if (current && JSON.parse(current.payload).kind === 'delete') fail('deleted', 409)
      const op = operation({ ...input, operationId: randomUUID(), base: current?.revision ?? 0,
        baseOperationId: current?.operation_id ?? null, at: input.at ?? now(), schema: VERSION })
      return append(account, null, op, op.value.base + 1)
    },
    push,
    pull: db.transaction((identity, input) => {
      frame(input, ['generation', 'session', 'cursor'])
      const state = relationship(identity, input)
      const start = cursorPosition(state, input.cursor)
      const operations = []
      let bytes = 1024
      let next = start
      let more = false
      for (const row of page.iterate(state.account, start, MAX_OPERATIONS + 1)) {
        const entry = historicalRow(row)
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
        if (operations.length === MAX_OPERATIONS || bytes > MAX_FRAME) {
          more = true
          break
        }
        operations.push(entry)
        next = row.sequence
      }
      return { version: VERSION, generation, session: state.session, operations, more, cursor: cursor(state, next) }
    }),
    ack: db.transaction((identity, input) => {
      frame(input, ['generation', 'session', 'cursor', 'final'])
      if (typeof input.final !== 'boolean') fail('invalid_frame')
      const state = relationship(identity, input)
      const next = cursorPosition(state, input.cursor)
      // A page can be acknowledged independently of the later end-of-cycle acknowledgment.
      const caughtUp = !page.get(state.account, next, 1)
      advance.run(next, input.final && caughtUp ? now() : state.last_success_at, state.account, state.device)
      if (input.final && caughtUp) clearRequest.run(state.account,state.device)
      return { ...descriptor(session.get(state.account, state.device)), caughtUp }
    }).immediate
  }
}

class MutationConflict extends Error {}

module.exports = { migrateSyncStore, syncStore }
