import type { DatabaseSync, StatementSync } from 'node:sqlite';

// These stores finish each statement synchronously and never change its per-statement settings.
export function cacheStatements(db: DatabaseSync): void {
  const prepare = db.prepare.bind(db);
  const statements = new Map<string, StatementSync>();
  db.prepare = sql => {
    const kept = statements.get(sql);
    if (kept) return kept;
    const statement = prepare(sql);
    // The number of placeholders in a batch can vary, so the set of SQL texts is unbounded.
    if (statements.size >= 256) statements.clear();
    statements.set(sql, statement);
    return statement;
  };
}
