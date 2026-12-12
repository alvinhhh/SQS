// Independent SELECTs share a D1 round trip and one snapshot. Some local bindings
// only implement prepared statements. Never interpret a failed read as an empty table.
export async function readBatch(db, statements) {
  const rows = db.batch ? await db.batch(statements) : await Promise.all(statements.map(statement => statement.all()));
  if (!Array.isArray(rows) || rows.length !== statements.length || rows.some(row => row?.success === false || !Array.isArray(row?.results))) {
    throw new Error('Incomplete D1 read batch.');
  }
  return rows;
}

// Scope this facade to one request's independent reads. A group of helpers
// called in the same turn shares a D1 round trip. Explicit snapshot batches
// stay intact and writes are never submitted through this interface.
export function groupedReads(db) {
  if (!db?.batch) return db;
  let pending = [];
  async function flush() {
    const group = pending;
    pending = [];
    if (group.length > 1) {
      try {
        const rows = await readBatch(db, group.map(item => item.statement));
        group.forEach((item, i) => item.resolve(rows[i]));
        return;
      } catch {
        // An optional enrichment can be unavailable. Retry the independent
        // SELECTs separately so one failed table cannot hide every section.
      }
    }
    for (const item of group) readOne(item.statement).then(item.resolve, item.reject);
  }
  async function readOne(statement) {
    const row = await statement.all();
    if (row?.success === false || !Array.isArray(row?.results)) throw new Error('Incomplete D1 read.');
    return row;
  }
  function wrap(statement) {
    const all = () => new Promise((resolve, reject) => {
      pending.push({ statement, resolve, reject });
      if (pending.length === 1) queueMicrotask(flush);
    });
    return {
      statement, all,
      bind: (...args) => wrap(statement.bind(...args)),
      async first() { return (await all()).results[0] ?? null; },
    };
  }
  return {
    prepare(sql) {
      if (!/^\s*(?:SELECT|WITH)\b/i.test(sql)) throw new Error('Expected a read query.');
      return wrap(db.prepare(sql));
    },
    batch: queries => db.batch(queries.map(query => query.statement)),
  };
}
