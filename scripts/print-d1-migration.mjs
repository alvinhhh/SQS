// Prints idempotent SQL to initialize or upgrade D1 ahead of deploying the Worker,
// so the first live request stays well inside Cloudflare's free-plan per-request query budget.
// Usage:
//   node scripts/print-d1-migration.mjs > /tmp/sqs-migrate.sql
//   npx wrangler d1 execute sqs-catalog --remote --file=/tmp/sqs-migrate.sql
//
// The output is the whole schema at SCHEMA_VERSION (3: the starter checklist, dismissed changelog
// records, guests, guest reach-outs with their one-open-request partial unique index, and the
// guest board), so a database at any earlier version ends up the same as a new one.
import { SCHEMA_VERSION, catalogSchema } from '../catalog-storage.js';

const statements = [
  'CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  ...catalogSchema,
  `UPDATE intro_requests SET status = 'withdrawn', revision = revision + 1
    WHERE status = 'pending' AND contact_id IS NOT NULL AND id NOT IN
    (SELECT MIN(id) FROM intro_requests WHERE status = 'pending' GROUP BY requester_id, connector_id, contact_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS intro_pending_contact ON intro_requests(requester_id, connector_id, contact_id)
    WHERE status = 'pending' AND contact_id IS NOT NULL`,
  `UPDATE intro_requests SET status = 'withdrawn', revision = revision + 1
    WHERE status = 'pending' AND wishlist_id IS NOT NULL AND id NOT IN
    (SELECT MIN(id) FROM intro_requests WHERE status = 'pending' GROUP BY requester_id, connector_id, wishlist_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS intro_pending_wishlist ON intro_requests(requester_id, connector_id, wishlist_id)
    WHERE status = 'pending' AND wishlist_id IS NOT NULL`,
  'DROP TABLE IF EXISTS notifications',
  'DROP TABLE IF EXISTS notification_settings',
  `INSERT OR REPLACE INTO catalog_meta VALUES ('schema_version', '${SCHEMA_VERSION}')`,
];

console.log(statements.map((sql) => sql.trim() + ';').join('\n\n'));
