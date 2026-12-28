const { randomUUID } = require('node:crypto')

function migratePortableBackup(db, checkpoint = () => {}) {
  if (db.inTransaction) throw new Error('Portable backup migration requires its own transaction')
  const foreignKeys = db.pragma('foreign_keys', { simple: true })
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='portable_installation'").get()) {
        if (db.prepare('SELECT count(*) AS count FROM portable_installation').get().count !== 1) {
          throw new Error('Portable backup migration marker is invalid')
        }
        return
      }
      for (const [table, column] of [['completions', 'completed_at'], ['goals', 'created_at'], ['habit_relationships', 'created_at']]) {
        const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.sql
        const opening = new RegExp('^CREATE TABLE (?:' + table + '|"'+ table +'")\\s*\\(', 'i')
        const constraint = new RegExp('\\b' + column + '\\s+TEXT\\s+NOT\\s+NULL\\b', 'i')
        if (!definition || !opening.test(definition) || !constraint.test(definition)) {
          throw new Error('Unexpected schema for portable backup migration: ' + table)
        }
        const dependents = db.prepare(
          "SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name"
        ).all(table)
        const staging = 'portable_stage_' + table
        db.exec(definition.replace(opening, 'CREATE TABLE ' + staging + ' (').replace(constraint, column + ' TEXT'))
        const count = db.prepare('SELECT count(*) AS count FROM ' + table).get().count
        const names = db.pragma('table_info(' + table + ')').map(({ name }) => '"' + name.replaceAll('"', '""') + '"')
        const columns = ['rowid', ...names].join(', ')
        const inserted = db.prepare('INSERT INTO ' + staging + ' (' + columns + ') SELECT ' + columns + ' FROM ' + table).run()
        if (inserted.changes !== count) throw new Error('Portable migration row count differs for ' + table)
        db.exec('DROP TABLE ' + table + '; ALTER TABLE ' + staging + ' RENAME TO ' + table)
        for (const { sql } of dependents) db.exec(sql)
        checkpoint(table)
      }
      db.exec(`
        CREATE TABLE portable_installation (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE portable_metadata (
          user_id TEXT NOT NULL REFERENCES users(id), type TEXT NOT NULL, record_id TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(user_id,type,record_id)
        );
        CREATE TABLE portable_recovery (
          id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
          created_at TEXT NOT NULL, sha256 TEXT NOT NULL, archive BLOB NOT NULL
        );
        CREATE INDEX portable_recovery_owner ON portable_recovery(user_id,created_at);
      `)
      db.prepare('INSERT INTO portable_installation VALUES (?)').run(randomUUID())
      if (db.pragma('foreign_key_check').length || db.pragma('quick_check', { simple: true }) !== 'ok') {
        throw new Error('Portable backup migration did not preserve database integrity')
      }
      checkpoint('commit')
    }).immediate()
  } finally {
    db.pragma('foreign_keys = ' + (foreignKeys ? 'ON' : 'OFF'))
  }
}

module.exports = { migratePortableBackup }
