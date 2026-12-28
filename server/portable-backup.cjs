const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto')
const express = require('express')
const { AWARDS, LIMIT, pack, unpack, readArchive, hash, key, normalized, equivalent, fail, originOf } = require('./portable-archive.cjs')
const { portableWorkspace } = require('./portable-work.cjs')

const MIME = 'application/vnd.habitline.backup+zip'
const sortable = (values) => [...values].sort()
const frequency = (revision) => {
  if (revision.frequency === 'weekly_count' || revision.frequency === 'monthly_count') {
    return { type: revision.frequency, target: revision.target }
  }
  if (revision.frequency === 'daily') return { type: 'daily' }
  return { type: 'weekly', days: Array.from({ length: 7 }, (_, day) => day).filter(day => revision.days & (1 << day)) }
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
  const getRecordMetadata = db.prepare('SELECT value FROM portable_metadata WHERE user_id=? AND type=? AND record_id=?')
  // Leave oversized native schedule text in SQLite. It cannot fit a replica operation.
  const ownedHabit = db.prepare('SELECT * FROM habits WHERE user_id=? AND id=? AND length(CAST(schedule_history AS BLOB))<=262144')
  db.exec('CREATE INDEX IF NOT EXISTS xp_events_replica_owner_completion ON xp_events(user_id,completion_id)')
  const replicaScan = {
    habit: db.prepare('SELECT id FROM habits WHERE user_id=? AND id>? ORDER BY id LIMIT 16'),
    completion: db.prepare('SELECT id FROM completions WHERE user_id=? AND id>? ORDER BY id LIMIT 16'),
    link: db.prepare('SELECT id FROM habit_relationships WHERE user_id=? AND id>? ORDER BY id LIMIT 16'),
    goal: db.prepare('SELECT id FROM goals WHERE user_id=? AND id>? ORDER BY id LIMIT 16'),
    challenge: db.prepare("SELECT id FROM challenges WHERE owner_id=? AND scope='personal' AND id>? ORDER BY id LIMIT 16"),
    milestone: db.prepare('SELECT kind,subject_id FROM milestones WHERE user_id=? AND (kind,subject_id)>(?,?) ORDER BY kind,subject_id LIMIT 16'),
    delete: db.prepare("SELECT record_id AS id FROM portable_metadata WHERE user_id=? AND type='delete' AND record_id>? ORDER BY record_id LIMIT 16"),
    reverse: db.prepare(`SELECT DISTINCT x.completion_id AS id FROM xp_events x WHERE x.user_id=? AND x.completion_id>?
      AND NOT EXISTS(SELECT 1 FROM completions c WHERE c.id=x.completion_id AND c.user_id=x.user_id)
      ORDER BY x.completion_id LIMIT 16`)
  }
  const replicaRows = {
    completion: db.prepare('SELECT * FROM completions WHERE user_id=? AND id=?'),
    link: db.prepare('SELECT * FROM habit_relationships WHERE user_id=? AND id=?'),
    goal: db.prepare('SELECT * FROM goals WHERE user_id=? AND id=?'),
    challenge: db.prepare("SELECT * FROM challenges WHERE owner_id=? AND id=? AND scope='personal'"),
    milestone: db.prepare('SELECT * FROM milestones WHERE user_id=? AND kind=? AND subject_id=?'),
    goalLinks: db.prepare('SELECT habit_id FROM goal_habits WHERE goal_id=? ORDER BY habit_id LIMIT 201'),
    challengeLinks: db.prepare('SELECT habit_id FROM challenge_habits WHERE challenge_id=? AND user_id=? ORDER BY habit_id LIMIT 51'),
    members: db.prepare('SELECT * FROM challenge_members WHERE challenge_id=? LIMIT 2'),
    xp: db.prepare('SELECT * FROM xp_events WHERE user_id=? AND completion_id=? ORDER BY kind LIMIT 3')
  }
  const archiveXp = db.prepare(`SELECT completion_id,kind FROM xp_events WHERE user_id=?
    AND (completion_id,kind)>(?,?) ORDER BY completion_id,kind LIMIT 16`)
  const archiveXpRow = db.prepare('SELECT * FROM xp_events WHERE user_id=? AND completion_id=? AND kind=?')
  const workspace = portableWorkspace(db)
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
  const protectedQuery = db.prepare(
      "SELECT h.id FROM habits h WHERE h.user_id=? AND (" +
      "EXISTS(SELECT 1 FROM challenge_habits l JOIN challenges c ON c.id=l.challenge_id WHERE l.habit_id=h.id AND (c.scope<>'personal' OR c.owner_id<>h.user_id OR l.user_id<>h.user_id)) OR " +
      "EXISTS(SELECT 1 FROM goal_habits l JOIN goals g ON g.id=l.goal_id WHERE l.habit_id=h.id AND g.user_id<>h.user_id) OR " +
      "EXISTS(SELECT 1 FROM habit_relationships l WHERE (l.habit_id=h.id OR l.related_habit_id=h.id) AND l.user_id<>h.user_id) OR " +
      "EXISTS(SELECT 1 FROM completions c WHERE c.habit_id=h.id AND c.user_id<>h.user_id)) ORDER BY h.id"
    )
  const protectedHabits = owner => protectedQuery.all(owner).map(({ id }) => id)

  function habitData(h, extra) {
    const history = JSON.parse(h.schedule_history)
    const current = { startDate: h.start_date, frequency: JSON.parse(h.frequency), points: h.points, isArchived: Boolean(h.is_archived) }
    const revisions = [...history, current].map((entry, i) => {
      const from = i === 0 ? extra.firstEffectiveOn ?? null : history[i-1].until
      const daily = entry.frequency?.type === 'daily'
      const flexible = ['weekly_count', 'monthly_count'].includes(entry.frequency?.type)
      if (!daily && !flexible && (entry.frequency?.type !== 'weekly' || !Array.isArray(entry.frequency.days) ||
        !entry.frequency.days.length || !entry.frequency.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6))) {
        fail('A saved schedule uses a format this backup cannot preserve.')
      }
      return { id: extra.revisionIds?.[from ?? 'initial'] || stableRevision(h.id, from), from, start: entry.startDate,
        days: daily || flexible ? 127 : entry.frequency.days.reduce((mask, day) => mask | (1 << day), 0),
        frequency: entry.frequency.type, points: entry.points, archived: entry.isArchived,
        ...(flexible ? { target: entry.frequency.target } : {}) }
    })
    return {
      id: h.id, name: h.name, description: h.description, category: h.category, icon: h.icon, priority: h.priority,
      difficulty: extra.difficulty ?? null, habitType: extra.androidTypeMissing && h.type === 'binary' ? null : h.type,
      createdAt: h.created_at, updatedAt: extra.updatedAt ?? null, reward: h.xp_value, reminderTime: h.reminder_time,
      ...(extra.evolution ? { evolution: extra.evolution } : {}),
      reminderDays: h.reminder_time === extra.reminderTime && h.reminder_time !== null ? extra.reminderDays : null, revisions,
    }
  }

  function replicaRecord(owner, type, data) {
    const record = { type,data }
    const origin = getRecordMetadata.get(owner,'origin',key(record))
    if (origin) record.origin = JSON.parse(origin.value)
    return record
  }

  function eligibleChallenge(owner, id) {
    const [member, other] = replicaRows.members.all(id)
    return member && !other && member.user_id === owner && member.state === 'active' &&
      member.joined_on === null && member.target_override === null
  }

  function* replicaIds(entity, query, owner) {
    let key = entity === 'milestone' ? ['', ''] : ['']
    for (;;) {
      const page = query.all(owner,...key)
      if (!page.length) return
      yield* page
      const last = page.at(-1)
      key = entity === 'milestone' ? [last.kind,last.subject_id] : [last.id]
    }
  }

  function* project(owner, archive = false) {
    const xp = id => replicaRows.xp.all(owner,id).map(r => replicaRecord(owner,'xp',
      { completion: id,habit: r.habit_id,day: r.day,kind: r.kind,amount: r.amount,at: r.at }))
    for (const [entity,query] of Object.entries(replicaScan)) {
      if (archive && entity === 'reverse') continue
      for (const item of replicaIds(entity,query,owner)) {
        const id = entity === 'milestone' ? item.kind + '/' + item.subject_id : item.id
        let data, history = [], at, kind = entity, keyId = id
        switch (entity) {
          case 'habit': {
            const habit = ownedHabit.get(owner,id)
            try {
              if (!habit) fail('This backup exceeds the archive record or size limit.')
              const extra = getRecordMetadata.get(owner,'habit',id)
              data = habitData(habit, JSON.parse(extra?.value ?? '{}'))
            } catch (error) { if (archive) throw error; break }
            if (!archive) data = { ...data,reminderTime: null,reminderDays: null,updatedAt: null }
            break
          }
          case 'completion': {
            const r = replicaRows.completion.get(owner,id)
            history = xp(id)
            const target = JSON.parse(getRecordMetadata.get(owner,'completion-target',id)?.value ?? 'null')
            data = { ...(target ? { targetVersion: target } : {}), id,habit: r.habit_id,day: r.date,at: r.completed_at,points: r.points_earned,
              xp: history.find(row => row.data.kind === 'award')?.data.amount ?? null }
            break
          }
          case 'link': {
            const r = replicaRows.link.get(owner,id)
            const [first,second] = sortable([r.habit_id,r.related_habit_id])
            data = { id,first,second,kind: r.relationship_type,createdAt: r.created_at }
            break
          }
          case 'goal':
          case 'challenge': {
            const r = replicaRows[entity].get(owner,id)
            if (entity === 'challenge' && !eligibleChallenge(owner,id)) {
              if (archive) fail('A personal challenge has membership this backup cannot preserve.')
              break
            }
            const links = entity === 'goal' ? replicaRows.goalLinks.all(id) : replicaRows.challengeLinks.all(id,owner)
            data = { id,title: r.title,description: r.description,target: r.target,start: r.start_date,
              end: entity === 'goal' ? r.target_date : r.end_date,archivedOn: r.archived_on,
              habits: links.map(link => link.habit_id),
              ...(entity === 'goal' ? { createdAt: r.created_at } : { mode: r.mode }) }
            break
          }
          case 'milestone': {
            const r = replicaRows.milestone.get(owner,item.kind,item.subject_id)
            if (!AWARDS.test(r.kind) || (r.kind === 'challenge-complete' &&
                !(replicaRows.challenge.get(owner,r.subject_id) && eligibleChallenge(owner,r.subject_id)) &&
                !getRecordMetadata.get(owner,'personal-milestone',r.subject_id))) break
            data = { kind: r.kind,subject: r.subject_id,title: r.title,description: r.description,day: r.earned_on }
            break
          }
          case 'delete': {
            const r = JSON.parse(getRecordMetadata.get(owner,'delete',id).value)
            if (archive) { data = r; break }
            kind = r.entity
            keyId = r.id
            if (owned[kind]?.get(keyId)?.owner === owner) continue
            at = r.at
            if (kind === 'completion') history = xp(keyId)
            break
          }
          case 'reverse': {
            if (getRecordMetadata.get(owner,'delete','completion/' + id)) continue
            kind = 'completion'
            history = xp(id)
            at = history.find(row => row.data.kind === 'reverse')?.data.at
            break
          }
        }
        if (archive) {
          yield data ? replicaRecord(owner,entity,data) : { omitted: id }
          continue
        }
        yield { entity: kind,id: keyId,unit: data || at ? {
          entity: kind,id: keyId,record: data ? replicaRecord(owner,kind,data) : null,ledger: history,
          ...(at ? { at } : {})
        } : null }
      }
    }
    if (archive) {
      let after = ['','']
      for (;;) {
        const page = archiveXp.all(owner,...after)
        if (!page.length) break
        for (const item of page) {
          const r = archiveXpRow.get(owner,item.completion_id,item.kind)
          yield replicaRecord(owner,'xp',{ completion: r.completion_id,habit: r.habit_id,day: r.day,
            kind: r.kind,amount: r.amount,at: r.at })
        }
        const last = page.at(-1)
        after = [last.completion_id,last.kind]
      }
    }
  }

  function snapshot(owner) {
    const records = []
    const add = (type, data) => records.push({ type, data })
    const meta = new Map(getMetadata.all(owner).map(row => [row.type + '/' + row.record_id, JSON.parse(row.value)]))
    for (const h of db.prepare('SELECT * FROM habits WHERE user_id=? ORDER BY id').all(owner)) {
      add('habit', habitData(h, meta.get('habit/' + h.id) || {}))
    }
    const events = ledger.all(owner)
    const awards = new Map(events.filter(e => e.kind === 'award').map(e => [e.completion_id, e.amount]))
    for (const row of db.prepare('SELECT * FROM completions WHERE user_id=? ORDER BY id').all(owner)) {
      const version = meta.get('completion-target/' + row.id)
      add('completion', { ...(version ? { targetVersion: version } : {}), id: row.id, habit: row.habit_id, day: row.date, at: row.completed_at, points: row.points_earned, xp: awards.get(row.id) ?? null })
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
  function stageLive(owner, slot) {
    for (const item of project(owner,true)) {
      if (item.omitted) workspace.omit(slot,item.omitted)
      else workspace.stage(slot,item)
    }
  }
  function inspect(backup, live, incoming, merged, owner) {
    const conflictExamples = []
    const blocked = new Set()
    const block = reason => {
      if (blocked.size < 16) blocked.add(reason)
      else if (!blocked.has(reason)) blocked.add('Additional records are blocked.')
    }
    let matched = 0, added = 0, conflicts = 0
    for (const row of workspace.rows(incoming)) {
      const d = row.data
      const existing = workspace.find(live,row)
      if (existing && key(existing) === key(row) && equivalent(existing.data, d) &&
        equivalent(existing.origin ?? originOf(source(owner)), row.origin ?? originOf(backup.source))) { matched++; continue }
      if (row.type === 'milestone' && existing) {
        block('An earned milestone differs from the saved claim.')
        continue
      }
      const ownership = inputOwner(row)
      if ((ownership && (ownership.owner !== owner || ownership.scope && ownership.scope !== 'personal')) ||
        (row.type === 'milestone' && workspace.omitted(live,d.kind + '/' + d.subject))) {
        block(row.type + ' key is already reserved.')
      } else if (row.type === 'milestone' && d.kind === 'challenge-complete' &&
        owned.challenge.get(d.subject) && (owned.challenge.get(d.subject).owner !== owner || owned.challenge.get(d.subject).scope !== 'personal')) {
        block('An earned claim refers to a protected challenge.')
      } else if (row.type !== 'delete' && d.id && workspace.get(live,'delete/' + row.type + '/' + d.id)) {
        block(row.type + ' ' + d.id + ' has local deletion history.')
      } else if (row.type === 'delete' && (existing || workspace.get(live,d.entity + '/' + d.id))) {
        block('A deletion record conflicts with retained history.')
      } else if (existing) {
        conflicts++
        if (conflictExamples.length < 8) conflictExamples.push(key(row))
      } else {
        added++
        workspace.add(incoming,row)
      }
    }
    let protectedRemoval = 0
    for (const { id } of protectedQuery.iterate(owner)) if (!workspace.get(incoming,'habit/' + id)) protectedRemoval++
    if (backup.source.xpStep !== xpStep && (backup.records.xp || backup.records.milestone)) {
      block('This backup has a different XP rules step.')
    }
    let mergeIssue = null
    if (!blocked.size && !conflicts) {
      try {
        for (const row of workspace.rows(live)) workspace.stage(merged,row)
        for (const type of Object.keys(backup.records)) {
          for (const row of workspace.rows(incoming,type,true)) workspace.stage(merged,row)
        }
        workspace.validate(merged,source(owner),true)
      } catch (error) {
        if (error.status !== 400) throw error
        mergeIssue = error.message
      }
    }
    return { source: backup.source.platform, exportedAt: backup.exportedAt,counts: backup.records,added,matched,
      replaceRemoves: workspace.removes(live,incoming),conflicts,conflictExamples,blocked: [...blocked],protectedRemoval,
      sharedChallenges: sharedCount.get(owner).n,mergeIssue,
      canMerge: !blocked.size && !conflicts && !mergeIssue,canReplace: !blocked.size && !protectedRemoval }
  }
  const sharedCount = db.prepare("SELECT count(*) AS n FROM challenges WHERE owner_id=? AND scope<>'personal'")
  function token(owner, archive, live) {
    const digest = createHmac('sha256',secret)
    const add = (tag,value) => digest.update(JSON.stringify([tag,value]) + '\n')
    add('archive',[owner,hash(archive),sharedCount.get(owner).n])
    for (const row of workspace.rows(live)) add('row',normalized(row))
    for (const { id } of workspace.omissions(live)) add('omitted',id)
    for (const { id } of protectedQuery.iterate(owner)) add('protected',id)
    return digest.digest('hex')
  }
  function staged(owner, archive, action) {
    const { manifest, records } = readArchive(archive)
    return workspace.withSlots(3,(incoming,live,merged) => {
      let ordinal = 0
      for (const row of records()) {
        workspace.stage(incoming,row,ordinal++)
        if (ordinal % 16 === 0) checkpoint('stage')
      }
      workspace.validate(incoming)
      stageLive(owner,live)
      return action(manifest,live,incoming,merged)
    })
  }

  function write(owner, rows, archiveSource, replace) {
    let written = 0
    for (const type of ['habit','completion','link','goal','challenge','xp','milestone','delete']) {
      for (const row of rows(type)) {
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
            ...(d.evolution ? { evolution: d.evolution } : {}),
            revisionIds: Object.fromEntries(d.revisions.map(row => [row.from ?? 'initial', row.id])) }))
        } else if (type === 'completion') {
          db.prepare('INSERT INTO completions (id,user_id,habit_id,date,completed_at,points_earned) VALUES (?,?,?,?,?,?)')
            .run(d.id, owner, d.habit, d.day, d.at, d.points)
          if (d.targetVersion) putMetadata.run(owner, 'completion-target', d.id, JSON.stringify(d.targetVersion))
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
        if (++written % 16 === 0) checkpoint('apply-page')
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
    write(owner, type => backup.records.filter(row => row.type === type && (type !== 'milestone' || !savedClaims.has(key(row)))),
      backup.manifest.source, true)
  }

  function applyReplicaRecords(owner, records, origin, updateHabit = false) {
    if (!db.inTransaction) throw new Error('Replica writes require a database transaction')
    write(owner, type => records.filter(row => row.type === type), origin, updateHabit)
  }

  return {
    applyReplicaRecords,
    replicaHabit(owner, id) {
      const state = { records: [], unsupported: [], omittedMilestones: [], sharedChallenges: 0 }
      const habit = ownedHabit.get(owner,id)
      if (!habit) {
        if (owned.habit.get(id)?.owner === owner) state.unsupported.push('habit/' + id)
        return state
      }
      try {
        const data = habitData(habit, JSON.parse(getRecordMetadata.get(owner,'habit',id)?.value ?? '{}'))
        const origin = getRecordMetadata.get(owner,'origin','habit/' + id)
        state.records.push({ type: 'habit', data, ...(origin ? { origin: JSON.parse(origin.value) } : {}) })
      } catch {
        state.unsupported.push('habit/' + id)
      }
      return state
    },
    replicaSource: source,
    replicaCandidates: project,
    replicaExcluded(owner) {
      return db.prepare("SELECT count(*) AS n FROM challenges WHERE owner_id=? AND scope<>'personal'").get(owner).n
    },
    noteReplicaDeletion(owner, entity, id, at = new Date().toISOString()) {
      putMetadata.run(owner, 'delete', entity + '/' + id, JSON.stringify({ entity, id, at }))
    },
    recordImportedCompletion: (owner, id) => markImportedCompletion.run(owner, id),
    export: db.transaction(owner => pack(source(owner), snapshot(owner).records)),
    preview(owner, archive) {
      return db.transaction(() => staged(owner,archive,(manifest,live,incoming,merged) => ({
        ...inspect(manifest,live,incoming,merged,owner),token: token(owner,archive,live)
      })))()
    },
    apply(owner, archive, previewToken, mode) {
      if (!['merge','replace'].includes(mode)) fail('Choose merge or tracker replacement.')
      if (!/^[a-f0-9]{64}$/.test(previewToken ?? '')) conflict('Load a fresh backup preview.')
      return db.transaction(() => staged(owner,archive,(manifest,live,incoming,merged) => {
        if (!timingSafeEqual(Buffer.from(previewToken), Buffer.from(token(owner,archive,live)))) conflict('Backup preview changed. Review the file again.')
        const result = inspect(manifest,live,incoming,merged,owner)
        if (mode === 'merge' ? !result.canMerge : !result.canReplace) conflict('Backup conflicts must be resolved before applying it.')
        if (mode === 'replace') replaceAccount(owner,unpack(archive),snapshot(owner))
        else write(owner,type => workspace.rows(incoming,type,true),manifest.source,false)
        workspace.withSlots(1,projected => {
          stageLive(owner,projected)
          workspace.validate(projected,source(owner),true)
        })
        checkpoint('commit')
        return { mode, added: mode === 'merge' ? result.added : Object.values(manifest.records).reduce((sum,n) => sum + n,0),
          recovery: mode === 'replace' }
      })).immediate()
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
