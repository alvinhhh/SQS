// Independent SELECTs share a D1 round trip and one snapshot. Some local bindings
// only implement prepared statements. Never interpret a failed read as an empty table.
export async function readBatch(db, statements) {
  const rows = db.batch ? await db.batch(statements) : await Promise.all(statements.map(statement => statement.all()));
  if (!Array.isArray(rows) || rows.length !== statements.length || rows.some(row => row?.success === false || !Array.isArray(row?.results))) {
    throw new Error('Incomplete D1 read batch.');
  }
  return rows;
}
