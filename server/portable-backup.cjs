const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')
const express = require('express')
const { AWARDS, LIMIT, pack, unpack, hash, key, logicalKey, counts, normalized, equivalent, fail, originOf } = require('./portable-archive.cjs')

const MIME = 'application/vnd.habitline.backup+zip'
const sortable = (values) => [...values].sort()
const frequency = (revision) => revision.frequency === 'daily' ? { type: 'daily' } : {
  type: 'weekly', days: Array.from({ length: 7 }, (_, day) => day).filter(day => revision.days & (1 << day)),
}
const stableRevision = (habit, from) => {
  const value = hash(JSON.stringify(['schedule', habit, from]))
  return value.slice(0,8) + '-' + value.slice(8,12) + '-5' + value.slice(13,16) + '-8' + value.slice(17,20) + '-' + value.slice(20,32)
}
const conflict = (message) => { throw Object.assign(new Error(message), { status: 409 }) }

function portableBackup(db, xpStep = 100, checkpoint = () => {}) {
  const secret = randomBytes(32)
  const installation = db.prepare('SELECT id FROM portable_installation').get().id
  const source = (owner) => ({ platform: 'laptop', app: 'habitline-web', schema: 'sqlite-stage-f1', installation, profile: owner, xpStep })
  const getMetadata = db.prepare('SELECT type,record_id,value FROM portable_metadata WHERE user_id=?')
  const putMetadata = db.prepare('INSERT INTO portable_metadata VALUES (?,?,?,?) ON CONFLICT(user_id,type,record_id) DO UPDATE SET value=excluded.value')
  const delMetadata = db.prepare('DELETE FROM portable_metadata WHERE user_id=? AND type=? AND record_id=?')
  const ledger = db.prepare('SELECT * FROM xp_events WHERE user_id=? ORDER BY rowid')
  const markImportedCompletion = db.prepare(`INSERT INTO portable_metadata VALUES (?, 'imported-completion', ?, 'true')
    ON CONFLICT(user_id,type,record_id) DO NOTHING`)
  const owned = {
    habit: db.prepare('SELECT user_id AS owner FROM habits WHERE id=?'),
    completion: db.prepare('SELECT user_id AS owner FROM completions WHERE id=?'),
    link: db.prepare('SELECT user_id AS owner FROM habit_relationships WHERE id=?'),
    goal: db.prepare('SELECT user_id AS owner FROM goals WHERE id=?'),
    challenge: db.prepare('SELECT owner_id AS owner,scope FROM challenges WHERE id=?'),
    xp: db.prepare('SELECT user_id AS owner FROM xp_events WHERE completion_id=? LIMIT 1'),
  }
  function protectedHabits(owner) {
    return db.prepare(
      "SELECT h.id FROM habits h WHERE h.user_id=? AND (" +
      "EXISTS(SELECT 1 FROM challenge_habits l JOIN challenges c ON c.id=l.challenge_id WHERE l.habit_id=h.id AND (c.scope<>'personal' OR c.owner_id<>h.user_id OR l.user_id<>h.user_id)) OR " +
      "EXISTS(SELECT 1 FROM goal_habits l JOIN goals g ON g.id=l.goal_id WHERE l.habit_id=h.id AND g.user_id<>h.user_id) OR " +
      "EXISTS(SELECT 1 FROM habit_relationships l WHERE (l.habit_id=h.id OR l.related_habit_id=h.id) AND l.user_id<>h.user_id) OR " +
      "EXISTS(SELECT 1 FROM completions c WHERE c.habit_id=h.id AND c.user_id<>h.user_id)) ORDER BY h.id"
    ).all(owner).map(({ id }) => id)
  }

  function snapshot(owner) {
    const records = []
    const add = (type, data) => records.push({ type, data })
    const meta = new Map(getMetadata.all(owner).map(row => [row.type + '/' + row.record_id, JSON.parse(row.value)]))
    for (const h of db.prepare('SELECT * FROM habits WHERE user_id=? ORDER BY id').all(owner)) {
      const extra = meta.get('habit/' + h.id) || {}
      const history = JSON.parse(h.schedule_history)
      const current = { startDate: h.start_date, frequency: JSON.parse(h.frequency), points: h.points, isArchived: Boolean(h.is_archived) }
      const revisions = [...history, current].map((entry, i) => {
        const from = i === 0 ? extra.firstEffectiveOn ?? null : history[i-1].until
        const daily = entry.frequency?.type === 'daily'
        if (!daily && (entry.frequency?.type !== 'weekly' || !Array.isArray(entry.frequency.days) ||
          !entry.frequency.days.length || !entry.frequency.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6))) {
          fail('A saved schedule uses a format this backup cannot preserve.')
        }
        return { id: extra.revisionIds?.[from ?? 'initial'] || stableRevision(h.id, from), from, start: entry.startDate,
          days: daily ? 127 : entry.frequency.days.reduce((mask, day) => mask | (1 << day), 0),
          frequency: entry.frequency.type, points: entry.points, archived: entry.isArchived }
      })
      add('habit', {
        id: h.id, name: h.name, description: h.description, category: h.category, icon: h.icon, priority: h.priority,
        difficulty: extra.difficulty ?? null, habitType: extra.androidTypeMissing && h.type === 'binary' ? null : h.type,
        createdAt: h.created_at, updatedAt: extra.updatedAt ?? null, reward: h.xp_value, reminderTime: h.reminder_time,
        reminderDays: h.reminder_time === extra.reminderTime && h.reminder_time !== null ? extra.reminderDays : null, revisions,
      })
    }
    const events = ledger.all(owner)
    const awards = new Map(events.filter(e => e.kind === 'award').map(e => [e.completion_id, e.amount]))
    for (const row of db.prepare('SELECT * FROM completions WHERE user_id=? ORDER BY id').all(owner)) {
      add('completion', { id: row.id, habit: row.habit_id, day: row.date, at: row.completed_at, points: row.points_earned, xp: awards.get(row.id) ?? null })
    }
    for (const row of db.prepare('SELECT * FROM habit_relationships WHERE user_id=? ORDER BY id').all(owner)) {
      const [first, second] = sortable([row.habit_id, row.related_habit_id])
      add('link', { id: row.id, first, second, kind: row.relationship_type, createdAt: row.created_at })
    }
    const goalHabits = db.prepare('SELECT habit_id FROM goal_habits WHERE goal_id=? ORDER BY habit_id')
    for (const row of db.prepare('SELECT * FROM goals WHERE user_id=? ORDER BY id').all(owner)) {
      add('goal', { id: row.id, title: row.title, description: row.description, target: row.target, start: row.start_date,
        end: row.target_date, archivedOn: row.archived_on, habits: goalHabits.all(row.id).map(x => x.habit_id), createdAt: row.created_at })
    }
    const challengeHabits = db.prepare('SELECT habit_id FROM challenge_habits WHERE challenge_id=? AND user_id=? ORDER BY habit_id')
    const memberships = db.prepare('SELECT * FROM challenge_members WHERE challenge_id=?')
    const personal = db.prepare("SELECT * FROM challenges WHERE owner_id=? AND scope='personal' ORDER BY id").all(owner)
    const personalIds = new Set(personal.map(x => x.id))
    for (const row of personal) {
      const [member, other] = memberships.all(row.id)
      if (!member || other || member.user_id !== owner || member.state !== 'active' || member.joined_on !== null || member.target_override !== null) {
        fail('A personal challenge has membership this backup cannot preserve.')
      }
      add('challenge', { id: row.id, title: row.title, description: row.description, target: row.target, start: row.start_date,
        end: row.end_date, archivedOn: row.archived_on, habits: challengeHabits.all(row.id, owner).map(x => x.habit_id), mode: row.mode })
    }
    for (const row of events) add('xp', { completion: row.completion_id, habit: row.habit_id, day: row.day, kind: row.kind, amount: row.amount, at: row.at })
    const omittedMilestones = new Set()
    for (const row of db.prepare('SELECT * FROM milestones WHERE user_id=? ORDER BY kind,subject_id').all(owner)) {
      if (AWARDS.test(row.kind) && (row.kind !== 'challenge-complete' || personalIds.has(row.subject_id) ||
        meta.has('personal-milestone/' + row.subject_id))) {
        add('milestone', { kind: row.kind, subject: row.subject_id, title: row.title, description: row.description, day: row.earned_on })
      } else omittedMilestones.add(row.kind + '/' + row.subject_id)
    }
    for (const [name, value] of meta) if (name.startsWith('delete/')) add('delete', value)
    for (const row of records) {
      const origin = meta.get('origin/' + key(row))
      if (origin) row.origin = origin
    }
    return { records, protected: protectedHabits(owner), omittedMilestones: sortable(omittedMilestones),
      sharedChallenges: db.prepare("SELECT count(*) AS n FROM challenges WHERE owner_id=? AND scope<>'personal'").get(owner).n }
  }

  const inputOwner = (row) => {
    const d = row.data
    return row.type === 'xp' ? owned.xp.get(d.completion) :
      row.type === 'delete' ? owned[d.entity]?.get(d.id) : owned[row.type]?.get(d.id)
  }
  const inspect = (backup, live, owner) => {
    const current = new Map(live.records.map(row => [key(row), row]))
    const byOccurrence = new Map(live.records.map(row => [logicalKey(row), row]))
    const incoming = new Map(backup.records.map(row => [key(row), row]))
    const added = []
    const differences = []
    const blocked = []
    let matched = 0
    for (const row of backup.records) {
      const d = row.data
      const existing = current.get(key(row)) ?? byOccurrence.get(logicalKey(row))
      if (existing && key(existing) === key(row) && equivalent(existing.data, d) &&
        equivalent(existing.origin ?? originOf(source(owner)), row.origin ?? originOf(backup.manifest.source))) { matched++; continue }
      if (row.type === 'milestone' && existing) {
        blocked.push('An earned milestone differs from the saved claim.')
        continue
      }
      const ownership = inputOwner(row)
      if ((ownership && (ownership.owner !== owner || ownership.scope && ownership.scope !== 'personal')) ||
        (row.type === 'milestone' && live.omittedMilestones.includes(d.kind + '/' + d.subject))) {
        blocked.push(row.type + ' key is already reserved.')
      } else if (row.type === 'milestone' && d.kind === 'challenge-complete' &&
        owned.challenge.get(d.subject) && (owned.challenge.get(d.subject).owner !== owner || owned.challenge.get(d.subject).scope !== 'personal')) {
        blocked.push('An earned claim refers to a protected challenge.')
      } else if (row.type !== 'delete' && d.id && current.has('delete/' + row.type + '/' + d.id)) {
        blocked.push(row.type + ' ' + d.id + ' has local deletion history.')
      } else if (row.type === 'delete' && (existing || current.has(d.entity + '/' + d.id))) {
        blocked.push('A deletion record conflicts with retained history.')
      } else if (existing) {
        differences.push(key(row))
      } else added.push(row)
    }
    const removes = live.records.filter(row => row.type !== 'delete' && row.type !== 'milestone' && !incoming.has(key(row)))
    const protectedRemoval = live.protected.filter(id => !incoming.has('habit/' + id))
    if (backup.manifest.source.xpStep !== xpStep && backup.records.some(row => row.type === 'xp' || row.type === 'milestone')) {
      blocked.push('This backup has a different XP rules step.')
    }
    // A merged graph can fail validation even when the incoming replacement is valid.
    let mergeIssue = null
    if (!blocked.length && !differences.length) {
      try { pack(source(owner), [...live.records, ...added]) }
      catch (error) { mergeIssue = error.message }
    }
    return { added, public: { source: backup.manifest.source.platform, exportedAt: backup.manifest.exportedAt,
      counts: counts(backup.records), added: added.length, matched, replaceRemoves: removes.length,
      conflicts: differences.length, conflictExamples: differences.slice(0, 8), blocked: [...new Set(blocked)],
      protectedRemoval: protectedRemoval.length, sharedChallenges: live.sharedChallenges, mergeIssue,
      canMerge: !blocked.length && !differences.length && !mergeIssue, canReplace: !blocked.length && !protectedRemoval.length } }
  }
  function token(owner, archive, state) {
    return createHmac('sha256', secret).update(JSON.stringify([owner, hash(archive), normalized(state)])).digest('hex')
  }

  function write(owner, records, archiveSource, replace) {
    for (const type of ['habit','completion','link','goal','challenge','xp','milestone','delete']) {
      for (const row of records.filter(row => row.type === type)) {
        const d = row.data
        const origin = row.origin ?? originOf(archiveSource)
        if (!equivalent(origin, originOf(source(owner)))) putMetadata.run(owner, 'origin', key(row), JSON.stringify(origin))
        else delMetadata.run(owner, 'origin', key(row))
        if (type === 'habit') {
          const last = d.revisions.at(-1)
          const past = d.revisions.slice(0, -1).map((revision, i) => ({
            until: d.revisions[i+1].from, startDate: revision.start, frequency: frequency(revision), points: revision.points, isArchived: revision.archived,
          }))
          const onConflict = replace ?
            ' ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,category=excluded.category,icon=excluded.icon,' +
            'type=excluded.type,frequency=excluded.frequency,start_date=excluded.start_date,points=excluded.points,priority=excluded.priority,' +
            'reminder_time=excluded.reminder_time,is_archived=excluded.is_archived,created_at=excluded.created_at,schedule_history=excluded.schedule_history,' +
            'xp_value=excluded.xp_value WHERE habits.user_id=excluded.user_id' : ''
          const change = db.prepare('INSERT INTO habits (id,user_id,name,description,category,icon,type,frequency,start_date,points,priority,' +
            'reminder_time,is_archived,created_at,schedule_history,xp_value) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)' + onConflict)
            .run(d.id, owner, d.name, d.description, d.category, d.icon, d.habitType ?? 'binary', JSON.stringify(frequency(last)),
              last.start, last.points, d.priority, d.reminderTime, Number(last.archived), d.createdAt, JSON.stringify(past), d.reward)
          if (change.changes !== 1) conflict('An existing habit could not be restored within this account.')
          putMetadata.run(owner, 'habit', d.id, JSON.stringify({ difficulty: d.difficulty, androidTypeMissing: d.habitType === null,
            updatedAt: d.updatedAt, firstEffectiveOn: d.revisions[0].from, reminderTime: d.reminderTime, reminderDays: d.reminderDays,
            revisionIds: Object.fromEntries(d.revisions.map(row => [row.from ?? 'initial', row.id])) }))
        } else if (type === 'completion') {
          db.prepare('INSERT INTO completions (id,user_id,habit_id,date,completed_at,points_earned) VALUES (?,?,?,?,?,?)')
            .run(d.id, owner, d.habit, d.day, d.at, d.points)
          markImportedCompletion.run(owner, d.id)
        } else if (type === 'link') {
          const [first, second] = sortable([d.first, d.second])
          db.prepare('INSERT INTO habit_relationships VALUES (?,?,?,?,?,?)').run(d.id, owner, first, second, d.kind, d.createdAt)
        } else if (type === 'goal') {
          db.prepare('INSERT INTO goals VALUES (?,?,?,?,?,?,?,?,?)').run(d.id, owner, d.title, d.description, d.target, d.start, d.end, d.archivedOn, d.createdAt)
          for (const habit of d.habits) db.prepare('INSERT INTO goal_habits VALUES (?,?)').run(d.id, habit)
        } else if (type === 'challenge') {
          db.prepare("INSERT INTO challenges VALUES (?,?,'personal',NULL,?,?,?,?,?,?,?)")
            .run(d.id, owner, d.title, d.description, d.start, d.end, d.target, d.mode, d.archivedOn)
          db.prepare("INSERT INTO challenge_members VALUES (?,?,'active',NULL,NULL)").run(d.id, owner)
          for (const habit of d.habits) db.prepare('INSERT INTO challenge_habits VALUES (?,?,?)').run(d.id, owner, habit)
        } else if (type === 'xp') {
          db.prepare('INSERT INTO xp_events VALUES (?,?,?,?,?,?,?)').run(d.completion, d.kind, owner, d.habit, d.day, d.amount, d.at)
        } else if (type === 'milestone') {
          db.prepare('INSERT INTO milestones VALUES (?,?,?,?,?,?)').run(owner, d.kind, d.subject, d.title, d.description, d.day)
          if (d.kind === 'challenge-complete') putMetadata.run(owner, 'personal-milestone', d.subject, '{}')
        } else {
          putMetadata.run(owner, 'delete', d.entity + '/' + d.id, JSON.stringify(d))
        }
      }
      checkpoint(type)
    }
  }

  function replaceAccount(owner, backup, live) {
    const archive = pack(source(owner), live.records)
    unpack(archive)
    db.prepare('INSERT INTO portable_recovery VALUES (?,?,?,?,?)').run(randomUUID(), owner, new Date().toISOString(), hash(archive), archive)
    checkpoint('preimage')
    for (const table of ['completions','habit_relationships','goals','xp_events']) {
      db.prepare('DELETE FROM ' + table + ' WHERE user_id=?').run(owner)
    }
    db.prepare("DELETE FROM challenges WHERE owner_id=? AND scope='personal'").run(owner)
    const savedClaims = new Set(live.records.filter(row => row.type === 'milestone').map(key))
    const keep = new Set(backup.records.filter(row => row.type === 'habit').map(row => row.data.id))
    for (const { type, data: d } of live.records) {
      if (type === 'milestone' && d.kind === 'challenge-complete') {
        putMetadata.run(owner, 'personal-milestone', d.subject, '{}')
      }
      if (type === 'habit' && !keep.has(d.id)) {
        db.prepare('DELETE FROM habits WHERE id=? AND user_id=?').run(d.id, owner)
        delMetadata.run(owner, 'habit', d.id)
      }
    }
    db.prepare(`DELETE FROM portable_metadata WHERE user_id=? AND
      (type='imported-completion' OR (type='origin' AND record_id NOT GLOB 'milestone/*'))`).run(owner)
    for (const row of live.records.filter(row => row.type === 'delete' && row.origin)) {
      putMetadata.run(owner, 'origin', key(row), JSON.stringify(row.origin))
    }
    write(owner, backup.records.filter(row => row.type !== 'milestone' || !savedClaims.has(key(row))), backup.manifest.source, true)
  }

  return {
    recordImportedCompletion: (owner, id) => markImportedCompletion.run(owner, id),
    export: db.transaction(owner => pack(source(owner), snapshot(owner).records)),
    preview(owner, archive) {
      const backup = unpack(archive)
      return db.transaction(() => {
        const live = snapshot(owner)
        return { ...inspect(backup, live, owner).public, token: token(owner, archive, live) }
      })()
    },
    apply(owner, archive, previewToken, mode) {
      if (!['merge','replace'].includes(mode)) fail('Choose merge or tracker replacement.')
      if (!/^[a-f0-9]{64}$/.test(previewToken ?? '')) conflict('Load a fresh backup preview.')
      const backup = unpack(archive)
      return db.transaction(() => {
        const live = snapshot(owner)
        if (!timingSafeEqual(Buffer.from(previewToken), Buffer.from(token(owner, archive, live)))) conflict('Backup preview changed. Review the file again.')
        const result = inspect(backup, live, owner)
        if (mode === 'merge' ? !result.public.canMerge : !result.public.canReplace) conflict('Backup conflicts must be resolved before applying it.')
        if (mode === 'replace') replaceAccount(owner, backup, live)
        else write(owner, result.added, backup.manifest.source, false)
        // Check the projected account after applying. Any adapter or integrity error rolls back.
        const projected = snapshot(owner)
        unpack(pack(source(owner), projected.records))
        checkpoint('commit')
        return { mode, added: mode === 'merge' ? result.added.length : backup.records.length, recovery: mode === 'replace' }
      }).immediate()
    },
    recovery(owner) {
      const row = db.prepare('SELECT archive,sha256 FROM portable_recovery WHERE user_id=? ORDER BY rowid DESC LIMIT 1').get(owner)
      if (!row) throw Object.assign(new Error('No tracker replacement recovery backup exists.'), { status: 404 })
      if (hash(row.archive) !== row.sha256) conflict('Recovery backup checksum differs.')
      unpack(row.archive)
      return row.archive
    }
  }
}

function installPortableBackup(app, db, requireUser, xpStep) {
  const service = portableBackup(db, xpStep)
  const raw = express.raw({ type: MIME, limit: LIMIT })
  const archive = (res, bytes, label) => res.type(MIME).attachment(label + '.habitline').type(MIME).send(bytes)
  app.get('/api/backup/export', requireUser, (req, res) => archive(res, service.export(req.userId), 'habitline-backup'))
  app.get('/api/backup/recovery', requireUser, (req, res) => archive(res, service.recovery(req.userId), 'habitline-recovery'))
  app.post('/api/backup/preview', requireUser, raw, (req, res) => res.json(service.preview(req.userId, req.body)))
  app.post('/api/backup/apply', requireUser, raw, (req, res) => res.json(
    service.apply(req.userId, req.body, req.get('X-Habitline-Backup-Preview'), req.query.mode)
  ))
  return service
}

module.exports = { MIME, installPortableBackup, portableBackup }
