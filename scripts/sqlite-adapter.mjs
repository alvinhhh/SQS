// Match the small D1 interface used by the app in local previews and SQLite tests.
export function d1Adapter(sqlite) {
  return {
    async batch(queries) {
      sqlite.exec('BEGIN');
      try {
        const results = queries.map(query => query.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    prepare(sql) {
      const statement = () => sqlite.prepare(sql);
      let bindings = [];
      const query = {
        bind(...values) { bindings = values; return query; },
        async all() { return { results: statement().all(...bindings) }; },
        async first() { return statement().get(...bindings) || null; },
        async run() { return query.execute(); },
        execute() {
          const prepared = statement();
          if (prepared.columns().length) return { results: prepared.all(...bindings), meta: { changes: 0 } };
          return { meta: { changes: Number(prepared.run(...bindings).changes) } };
        },
      };
      return query;
    },
  };
}
