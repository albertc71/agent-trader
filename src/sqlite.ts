import type { DatabaseSync, StatementSync } from 'node:sqlite';

// These stores finish each statement synchronously and never change its per-statement settings.
export function cacheStatements(db: DatabaseSync): void {
  const prepare = db.prepare.bind(db);
  const statements = new Map<string, StatementSync>();
  // History search adds triggers to the tables it indexes, and SQLite refuses a write whose trigger
  // fails. Search must never cost a trading write, so a write that succeeds only without the triggers
  // removes them for good.
  function withoutSearchTriggers<T>(error: unknown, inside: boolean, write: () => T): T {
    // A busy database is not a fault of the triggers, and a transaction SQLite has rolled back must not
    // be carried on as a single write.
    if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) === 5 || (inside && !db.isTransaction)) throw error;
    try {
      const triggers = prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB '*_history_*' OR name='fill_symbols')").all();
      if (!triggers.length) throw error;
      db.exec('SAVEPOINT without_search');
      try {
        for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
        // Without its triggers the index falls behind, so search stays off for this store.
        db.exec('DROP TABLE IF EXISTS history_store; CREATE TABLE IF NOT EXISTS history_off(at)');
        const result = write();
        db.exec('RELEASE without_search');
        return result;
      } catch (retry) {
        db.exec('ROLLBACK TO without_search; RELEASE without_search');
        throw retry;
      }
    } catch { throw error; }
  }
  function guarded<T>(write: () => T): T {
    const inside = db.isTransaction;
    try { return write(); } catch (error) { return withoutSearchTriggers(error, inside, write); }
  }
  function guard(statement: StatementSync): StatementSync {
    for (const method of ['run', 'get', 'all'] as const) {
      // The prototype's method is looked up at each call, so a cached statement behaves as an uncached one.
      const call = () => Object.getPrototypeOf(statement)[method] as (...args: unknown[]) => unknown;
      statement[method] = ((...args: unknown[]) => guarded(() => call().apply(statement, args))) as never;
    }
    return statement;
  }
  db.prepare = sql => {
    const kept = statements.get(sql);
    if (kept) return kept;
    // Only writes fire triggers. A failed read is the reader's to handle and must not attempt a write.
    const statement = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) ? guard(guarded(() => prepare(sql))) : prepare(sql);
    // Node's all() counts columns before SQLite re-prepares a wildcard after a schema change.
    if (sql.includes('*') && sql.replace(/\bCOUNT\s*\(\s*\*\s*\)/gi, '').includes('*')) return statement;
    // The number of placeholders in a batch can vary, so the set of SQL texts is unbounded.
    if (statements.size >= 256) statements.clear();
    statements.set(sql, statement);
    return statement;
  };
}
