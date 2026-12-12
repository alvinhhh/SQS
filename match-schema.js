// A single random revision identifies the entire D1 part of a directory snapshot.
// Imports, manual maintenance and direct edits go through the same triggers.
export const matchSchema = [
  'CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS catalog_maintenance (slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, started TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS match_scores (slot INTEGER PRIMARY KEY, marker TEXT NOT NULL, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS member_matches (member_id TEXT PRIMARY KEY, directory TEXT NOT NULL, items TEXT NOT NULL) WITHOUT ROWID',
  "INSERT OR IGNORE INTO catalog_meta VALUES ('roster_revision', lower(hex(randomblob(16))))",
  ...['catalog_messages', 'catalog_omissions', 'member_subjects', 'additions'].flatMap(table =>
    ['insert', 'update', 'delete'].map(event => {
      // A link edit does not change the roster. A changed privacy choice does.
      const condition = table !== 'additions' ? '' : event === 'update'
        ? 'WHEN OLD.hide IS NOT NEW.hide OR OLD.member_id IS NOT NEW.member_id'
        : `WHEN ${event === 'insert' ? 'NEW' : 'OLD'}.hide IS NOT '[]'`;
      const erase = table === 'catalog_omissions' && event !== 'delete';
      return `CREATE TRIGGER IF NOT EXISTS roster_${table}_${event} AFTER ${event} ON ${table} ${condition}
        BEGIN
          UPDATE catalog_meta SET value = lower(hex(randomblob(16))) WHERE key = 'roster_revision';
          ${erase ? 'DELETE FROM match_scores; DELETE FROM member_matches;' : ''}
        END`;
    })),
];
