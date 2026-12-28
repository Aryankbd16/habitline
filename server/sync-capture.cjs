const { diffUnits, snapshotUnits } = require('./sync-projection.cjs')
const { syncWork } = require('./sync-work.cjs')

function captureTrackerWrite(db, sync, backup, account, write, habitId) {
  const work = habitId ? null : syncWork(db)
  const project = () => work ? work.snapshot(backup,account) : snapshotUnits(backup.replicaHabit(account,habitId))
  return db.transaction(() => {
    const before = project()
    let after
    try {
      const result = write()
      after = project()
      for (const change of work ? work.changes(before, after) : diffUnits(before, after)) {
        sync.recordLocal(account, change)
        if (change.kind === 'delete') backup.noteReplicaDeletion(account, change.entity, change.id, change.at)
      }
      return result
    } finally {
      if (work) {
        if (after) work.dispose(after)
        work.dispose(before)
      }
    }
  }).immediate()
}

// Tracker handlers are synchronous. Hold the HTTP response until the outer write
// transaction commits. This also covers existing nested service transactions.
function trackedRoutes(app, db, getSync, getBackup) {
  const paths = /^\/api\/(?:habits|completions|habit-relationships|goals|data|backup\/apply|milestones|social\/challenges)(?:\/|$)/
  function wrap(method, path, handler) {
    if (!paths.test(path) || (method === 'get' && path !== '/api/milestones' && !path.startsWith('/api/social/challenges'))) return handler
    return (req, res) => {
      const sync = getSync()
      if (!sync?.active(req.userId)) return handler(req, res)
      if ((method === 'delete' && path === '/api/data') || (path === '/api/backup/apply' && req.query.mode === 'replace')) {
        return res.status(409).json({ error: 'Tracker replacement is unavailable for a synchronized account. Export a backup to preserve its history.' })
      }
      const backup = getBackup()
      const end = res.end
      let response
      res.end = (...args) => { response = args; return res }
      try {
        const habitId = (path === '/api/habits/:habitId' && method === 'patch') || path === '/api/habits/:habitId/targets'
          ? req.params.habitId : undefined
        captureTrackerWrite(db, sync, backup, req.userId, () => handler(req, res), habitId)
      } catch (error) {
        if (response) {
          res.removeHeader('Content-Length')
          res.removeHeader('Content-Type')
          res.removeHeader('ETag')
        }
        throw error
      } finally {
        res.end = end
      }
      if (response) end.apply(res, response)
    }
  }
  return Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [
    method, (path, ...handlers) => app[method](path, ...handlers.slice(0, -1), wrap(method, path, handlers.at(-1))),
  ]))
}

module.exports = { trackedRoutes, captureTrackerWrite }
