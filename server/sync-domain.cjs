const { equivalent } = require('./portable-archive.cjs')

function syncDomain(db, backup) {
  const habits = db.prepare('SELECT user_id AS owner,reminder_time FROM habits WHERE id=?')
  const completions = db.prepare('SELECT user_id AS owner,habit_id,date FROM completions WHERE id=?')
  const links = db.prepare('SELECT user_id AS owner FROM habit_relationships WHERE id=?')
  const goals = db.prepare('SELECT user_id AS owner FROM goals WHERE id=?')
  const challenges = db.prepare('SELECT owner_id AS owner,scope,mode FROM challenges WHERE id=?')
  const rows = { habit: habits, completion: completions, link: links, goal: goals, challenge: challenges }
  const deleteRows = {
    habit: db.prepare('DELETE FROM habits WHERE id=? AND user_id=?'),
    completion: db.prepare('DELETE FROM completions WHERE id=? AND user_id=?'),
    link: db.prepare('DELETE FROM habit_relationships WHERE id=? AND user_id=?'),
    goal: db.prepare('DELETE FROM goals WHERE id=? AND user_id=?'),
    challenge: db.prepare("DELETE FROM challenges WHERE id=? AND owner_id=? AND scope='personal'"),
  }
  const dependency = db.prepare(`
    SELECT EXISTS(SELECT 1 FROM completions WHERE habit_id=@id) OR
           EXISTS(SELECT 1 FROM habit_relationships WHERE habit_id=@id OR related_habit_id=@id) OR
           EXISTS(SELECT 1 FROM goal_habits WHERE habit_id=@id) OR
           EXISTS(SELECT 1 FROM challenge_habits WHERE habit_id=@id) AS present
  `)
  const occurrence = db.prepare('SELECT id FROM completions WHERE habit_id=? AND date=?')
  const pair = db.prepare(`
    SELECT id FROM habit_relationships WHERE user_id=? AND
      ((habit_id=? AND related_habit_id=?) OR (related_habit_id=? AND habit_id=?))
  `)
  const earned = db.prepare('SELECT 1 FROM milestones WHERE user_id=? AND kind=? AND subject_id=?')
  const shared = db.prepare("SELECT 1 FROM challenges WHERE id=? AND (owner_id<>? OR scope<>'personal')")
  const members = db.prepare('SELECT user_id,state,joined_on,target_override FROM challenge_members WHERE challenge_id=? LIMIT 2')
  const xpEvents = db.prepare('SELECT user_id,habit_id,day,kind,amount,at FROM xp_events WHERE completion_id=?')
  const deleted = db.prepare("SELECT 1 FROM portable_metadata WHERE user_id=? AND type='delete' AND record_id=?")
  const habitProvenance = db.prepare("SELECT value FROM portable_metadata WHERE user_id=? AND type='habit' AND record_id=?")

  function dependsOn(owner, operation) {
    const d = operation.record?.data
    if (!d) return false
    const ids = {
      completion: () => [d.habit],
      link: () => [d.first, d.second],
      goal: () => d.habits,
      challenge: () => d.habits,
    }
    return ids[operation.entity]?.().some(id => habits.get(id)?.owner !== owner) ?? false
  }

  function ledgerChanges(owner, op) {
    const saved = xpEvents.all(op.id)
    for (const event of saved) {
      const wire = op.ledger.find(row => row.data.kind === event.kind)?.data
      if (event.user_id !== owner || !wire || !equivalent(wire, {
        completion: op.id, habit: event.habit_id, day: event.day, kind: event.kind, amount: event.amount, at: event.at,
      })) return null
    }
    return op.ledger.filter(row => !saved.some(event => event.kind === row.data.kind))
  }

  return function apply(account, op, prior, identity) {
    const { entity, id, kind, record, at } = op
    const stored = rows[entity]?.get(id)
    const d = record?.data
    if (stored && (stored.owner !== account || (entity === 'challenge' && stored.scope !== 'personal'))) {
      return 'ownership_conflict'
    }
    if (kind !== 'delete' && deleted.get(account, entity + '/' + id)) return 'deleted'
    if (dependsOn(account, op)) return 'dependency_conflict'
    if (entity === 'challenge' && stored) {
      const [member, otherMember] = members.all(id)
      if (!member || otherMember || member.user_id !== account || member.state !== 'active' ||
          member.joined_on !== null || member.target_override !== null) return 'protected_membership'
    }
    if (kind === 'create' && stored) return 'already_exists'
    if (kind !== 'create' && kind !== 'delete' && !stored) return 'missing_record'
    if (kind === 'delete' && stored && !prior) return 'unreviewed_record'
    const origin = { platform: 'android', installation: identity.installation, profile: identity.profile }
    const records = []

    if (entity === 'completion') {
      if (kind !== 'create' && kind !== 'delete') return 'immutable_completion'
      if (d?.targetVersion) {
        const meta = JSON.parse(habitProvenance.get(account, d.habit)?.value ?? '{}')
        if (meta.evolution?.filter(v => v.from <= d.day).at(-1)?.id !== d.targetVersion) return 'dependency_conflict'
      }
      if (d && occurrence.get(d.habit, d.day)) return 'occurrence_conflict'
      const additions = ledgerChanges(account, op)
      if (!additions) return 'immutable_ledger'
      if (op.ledger.length) {
        const { habit, day } = op.ledger[0].data
        const owner = habits.get(habit)?.owner
        // A balanced historical reversal can arrive before an absent parent's
        // tombstone. It owns no live dependent and contributes zero XP.
        if ((owner !== account && (owner || kind !== 'delete')) ||
           (stored && (stored.habit_id !== habit || stored.date !== day))) return 'dependency_conflict'
      }
      records.push(...additions)
    }
    if (entity === 'link' && d) {
      const existing = pair.get(account, d.first, d.second, d.first, d.second)
      if (existing && existing.id !== id) return 'relationship_conflict'
    }
    if (entity === 'challenge' && d && stored && stored.mode !== d.mode) return 'immutable_challenge_mode'
    if (entity === 'milestone' && (earned.get(account, d.kind, d.subject) ||
        (d.kind === 'challenge-complete' && shared.get(d.subject, account)))) return 'immutable_claim'

    if (kind === 'delete') {
      if (entity === 'habit' && stored && dependency.get({ id }).present) return 'dependency_conflict'
      deleteRows[entity].run(id, account)
      records.push({ type: 'delete', data: { entity, id, at } })
    } else if (entity === 'habit') {
      const localTime = stored?.reminder_time ?? null
      const meta = JSON.parse(habitProvenance.get(account, id)?.value ?? '{}')
      const oldVersions = meta.evolution ?? []
      if (!equivalent(oldVersions, (d.evolution ?? []).slice(0, oldVersions.length))) return 'evolution_conflict'
      const appended = d.evolution?.[oldVersions.length]
      if (appended && db.prepare(`SELECT 1 FROM completions c JOIN portable_metadata m
          ON m.user_id=c.user_id AND m.record_id=c.id AND m.type='completion-target'
          WHERE c.user_id=? AND c.habit_id=? AND c.date>=? LIMIT 1`).get(account, id, appended.from)) return 'evolution_conflict'
      records.push({ ...record, data: { ...d, reminderTime: localTime,
        reminderDays: localTime !== null && meta.reminderTime === localTime ? meta.reminderDays ?? null : null } })
    } else {
      // Owned target/link updates replace the parent and its owned join set atomically.
      if (stored) deleteRows[entity].run(id, account)
      records.push(record)
    }
    backup.applyReplicaRecords(account, records, origin, entity === 'habit' && !!stored && kind !== 'delete')
    return null
  }
}

module.exports = { syncDomain }
