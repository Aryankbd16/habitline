const { randomUUID } = require('node:crypto')
const { logicalKey } = require('./portable-archive.cjs')
const { batch, frame, fail, matches, UUID } = require('./sync-protocol.cjs')
const { samePayload } = require('./sync-projection.cjs')
const { syncWork, isArchived } = require('./sync-work.cjs')

function syncReconciliation(db, store, backup) {
  const work = syncWork(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_review (
      account TEXT NOT NULL REFERENCES users(id), device TEXT NOT NULL REFERENCES pairing_devices(id),
      id TEXT NOT NULL UNIQUE, updated INTEGER NOT NULL, confirmation TEXT, laptop_digest TEXT,
      recovery INTEGER NOT NULL DEFAULT 0, applied_session TEXT, phone_digest TEXT,
      staged_count INTEGER NOT NULL DEFAULT 0, staged_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(account,device)
    );
    CREATE TABLE IF NOT EXISTS sync_review_records (
      review TEXT NOT NULL REFERENCES sync_review(id) ON DELETE CASCADE,
      entity TEXT NOT NULL, entity_id TEXT NOT NULL, operation_id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(review,entity,entity_id), UNIQUE(review,operation_id)
    );
  `)
  const columns = db.pragma('table_info(sync_review)')
  if (!columns.some(column => column.name === 'recovery')) db.exec('ALTER TABLE sync_review ADD COLUMN recovery INTEGER NOT NULL DEFAULT 0')
  if (!columns.some(column => column.name === 'applied_session')) db.exec('ALTER TABLE sync_review ADD COLUMN applied_session TEXT')
  if (!columns.some(column => column.name === 'phone_digest')) db.exec('ALTER TABLE sync_review ADD COLUMN phone_digest TEXT')
  if (!columns.some(column => column.name === 'staged_count')) db.transaction(() => {
    db.exec(`
      ALTER TABLE sync_review ADD COLUMN staged_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sync_review ADD COLUMN staged_bytes INTEGER NOT NULL DEFAULT 0;
      UPDATE sync_review SET
        staged_count=(SELECT count(*) FROM sync_review_records WHERE review=sync_review.id),
        staged_bytes=COALESCE((SELECT sum(length(CAST(payload AS BLOB))) FROM sync_review_records WHERE review=sync_review.id),0);
    `)
  }).immediate()
  const get = db.prepare('SELECT * FROM sync_review WHERE account=? AND device=?')
  const remove = db.prepare('DELETE FROM sync_review WHERE account=? AND device=?')
  const create = db.prepare('INSERT INTO sync_review(account,device,id,updated,recovery,phone_digest) VALUES(?,?,?,?,?,?)')
  const add = db.prepare('INSERT OR IGNORE INTO sync_review_records VALUES(?,?,?,?,?)')
  const saved = db.prepare('SELECT payload FROM sync_review_records WHERE review=? AND entity=? AND entity_id=?')
  const all = db.prepare('SELECT payload FROM sync_review_records WHERE review=? ORDER BY entity,entity_id')
  const stage = db.prepare('UPDATE sync_review SET staged_count=?,staged_bytes=? WHERE id=?')
  const freeze = db.prepare('UPDATE sync_review SET confirmation=?,laptop_digest=? WHERE id=?')
  const applied = db.prepare('UPDATE sync_review SET applied_session=? WHERE id=?')
  function withSnapshot(account, action) {
    const slot = work.snapshot(backup,account)
    try { return action(slot) } finally { work.dispose(slot) }
  }
  function review(identity, input) {
    const row = get.get(identity.account,identity.device)
    if (!row || input.review !== row.id || Date.now() - row.updated > 30 * 60_000) fail('review_expired', 409)
    return row
  }
  return {
    'review-start': db.transaction((identity, input) => {
      frame(input, ['recovery','snapshot','xpStep'])
      if (typeof input.recovery !== 'boolean' || !matches(/^[a-f0-9]{64}$/,input.snapshot)) fail('invalid_frame')
      if (input.xpStep !== backup.replicaSource(identity.account).xpStep) fail('incompatible_xp_rules',409)
      const status = store.status(identity, { version: 1 })
      if (!status.initialConfirmationRequired && !input.recovery) fail('already_initialized', 409)
      if (status.initialConfirmationRequired && input.recovery) fail('initial_confirmation_required', 409)
      const prior = get.get(identity.account,identity.device)
      if (prior && !prior.applied_session && prior.recovery === Number(input.recovery) &&
          prior.phone_digest === input.snapshot && Date.now() - prior.updated < 30 * 60_000) {
        return { review: prior.id, capturedAt: new Date(prior.updated).toISOString(), staged: prior.staged_count }
      }
      remove.run(identity.account,identity.device)
      const id = randomUUID()
      const stamp = Date.now()
      create.run(identity.account,identity.device,id,stamp,Number(input.recovery),input.snapshot)
      return { review: id, capturedAt: new Date(stamp).toISOString(), staged: 0 }
    }).immediate,
    'review-add': db.transaction((identity, input) => {
      frame(input, ['review', 'operations'])
      const row = review(identity, input)
      if (row.confirmation) fail('review_frozen', 409)
      let count = row.staged_count
      let bytes = row.staged_bytes
      for (const entry of batch(input.operations)) {
        const op = entry.value
        if (op.base !== 0 || !['create','delete'].includes(op.kind)) fail('invalid_snapshot')
        if (add.run(row.id,op.entity,op.id,op.operationId,entry.serialized).changes) {
          count++
          bytes += Buffer.byteLength(entry.serialized)
        } else if (saved.get(row.id,op.entity,op.id)?.payload !== entry.serialized) fail('duplicate_snapshot_record')
      }
      if (count > 20_000 || bytes > 8 * 1024 * 1024) fail('snapshot_too_large', 413)
      stage.run(count,bytes,row.id)
      return { staged: count }
    }).immediate,
    'review-preview': db.transaction((identity, input) => {
      frame(input, ['review'])
      const row = review(identity, input)
      return withSnapshot(identity.account, slot => {
        const laptop = work.stats(slot)
        if (laptop.count > 20_000) fail('snapshot_too_large', 413)
        const confirmation = randomUUID()
        freeze.run(confirmation,work.fingerprint(slot),row.id)
        const result = { upload: 0,download: laptop.count,merge: 0,skip: 0,resolve: 0,
          unsupported: laptop.unsupported + backup.replicaExcluded(identity.account),
          tombstones: laptop.tombstones,archived: laptop.archived,conflicts: [],
          unsupportedExamples: work.badKeys(slot),confirmation,established: store.active(identity.account) }
        for (const entry of all.iterate(row.id)) {
          const phone = JSON.parse(entry.payload)
          const key = phone.entity + '/' + phone.id
          const local = work.get(slot,key)
          if (local?.payload) result.download--
          if (!phone.record) result.tombstones++
          if (isArchived(phone)) result.archived++
          if (local?.payload && samePayload(JSON.parse(local.payload),phone)) result.skip++
          else if (local || phone.record && work.hasLogical(slot,logicalKey(phone.record))) {
            result.resolve++
            if (result.conflicts.length < 20) result.conflicts.push(key)
          } else result.upload++
        }
        result.merge = result.upload + result.download
        return result
      })
    }).immediate,
    'review-confirm': db.transaction((identity, input) => {
      frame(input, ['review','confirmation'])
      const row = review(identity,input)
      if (!matches(UUID,input.confirmation) || input.confirmation !== row.confirmation) fail('review_changed',409)
      const status = store.status(identity, { version: 1 })
      if (row.applied_session) {
        if (status.session !== row.applied_session) fail('review_changed',409)
        return status
      }
      return withSnapshot(identity.account, slot => {
        if (work.fingerprint(slot) !== row.laptop_digest) fail('review_changed',409)
        if (!store.active(identity.account)) {
          for (const unit of work.changes(null,slot)) store.recordLocal(identity.account,unit)
        }
        const confirmed = row.recovery ? store.restartConfirmed(identity) : store.openConfirmed(identity)
        applied.run(confirmed.session,row.id)
        return confirmed
      })
    }).immediate,
  }
}

module.exports = { syncReconciliation }
