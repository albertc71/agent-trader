import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { foldText } from './fold-text.ts';
import { cacheStatements } from './sqlite.ts';

// The journal's text primary keys leave the FTS links dependent on implicit rowids.
// Never rebuild or VACUUM these tables without rebuilding their indexes too.
const instrument = "coalesce(t.payload->>'instrument', 'etoro:' || (t.payload->>'instrumentId'))";
const opening = (position: string) => `(SELECT payload->>'symbol' FROM intents WHERE kind='open' AND position_id=${position} LIMIT 1)`;
const stock = (symbol: string, key: string) =>
  `CASE WHEN ${symbol} IS NULL OR ${symbol} IN ('','UNKNOWN') OR ${symbol} GLOB 'ID:*' THEN char(57345) ELSE ${symbol} END, char(57344)||hex(${key})`;
const words = {
  intents: `t.kind,t.state,t.subject,t.order_id,t.position_id,t.detail,t.payload->>'orderId',
    ${stock(`coalesce(t.payload->>'symbol',${opening("coalesce(t.position_id,t.payload->>'positionId')")})`, instrument)}`,
  fills: `t.kind,t.instrument,t.order_id,t.position_id,a.strategy_id,a.entry_condition,a.exit_reason,
    ${stock(`coalesce(i.payload->>'symbol',${opening('t.position_id')})`, 't.instrument')}`,
  venue_closes: `'close',t.instrument,t.position_id,'venue-'||t.exit,a.strategy_id,${stock("i.payload->>'symbol'", 't.instrument')}`,
  risk_events: 't.kind,t.symbol,t.gate,t.gate_name,t.limit_name,t.detail',
  loop_events: 't.kind,t.symbol,t.summary,t.detail',
  session_plans: `t.market,t.day,t.trigger,t.mode,t.data->>'marketView',t.data->>'noTradeReasons',
    (SELECT group_concat(concat_ws(' ',value->>'symbol',value->>'rating',value->>'entryCondition',value->>'thesis'),' ')
     FROM json_each(t.data,'$.stocks'))`,
  news_screens: '', chart_screens: '',
};
type Table = keyof typeof words;
const sorts = {
  orders: 'json_array($.updated_at,$.created_at,$.id)', fills: 'json_array($.executed_at,$.intent_id)',
  risk: '$.seq', events: '$.seq', news: '$.id', charts: '$.id',
};
type LongList = keyof typeof sorts;
const lists: Partial<Record<Table, LongList>> = { intents: 'orders', fills: 'fills', venue_closes: 'fills',
  risk_events: 'risk', loop_events: 'events', news_screens: 'news', chart_screens: 'charts' };

function select(table: Table, where: string) {
  const id = table === 'fills' ? 't.intent_id' : table === 'venue_closes' ? 't.open_intent_id' : '';
  return `SELECT t.rowid AS id, fold(concat_ws(' ',${words[table]})) AS words FROM ${table} t
    ${id ? `JOIN intents i ON i.id=${id} LEFT JOIN attributions a ON a.intent_id=${id}` : ''} WHERE ${where}`;
}

// The index has its own file beside each store, so building it never takes a lock a trading write waits for.
const indexFile = (file: string) => file.replace(/(\.sqlite)?$/, '.search.sqlite');
// Triggers run inside trading writes, so they only note which rows changed, in a table with no
// constraint to refuse a row. Reading and indexing the words happens later, away from the store's lock.
// A row changed again is noted anew, under a number the indexer has not passed yet.
function mark(table: Table, row: string, from = '') {
  if (!words[table]) return '';
  return `DELETE FROM history_dirty WHERE name='${table}' AND id ${from ? `IN (SELECT ${row}.rowid ${from})` : `=${row}.rowid`};
    INSERT INTO history_dirty(name,id) SELECT '${table}',${row}.rowid ${from};`;
}

function change(table: Table, old: string, next: string, from = '') {
  const list = lists[table];
  if (!list) return '';
  const sort = table === 'venue_closes' ? "json_array($.closed_at,'venue:'||$.position_id)" : sorts[list];
  const key = (name: string) => name ? sort.replaceAll('$', name) : 'NULL';
  return `INSERT INTO ${list}_changes(before,after) SELECT ${key(old)},${key(next)} ${from};
    DELETE FROM ${list}_changes WHERE seq <= (SELECT max(seq)-128 FROM ${list}_changes);`;
}

function installTriggers(db: DatabaseSync, table: Table) {
  const list = lists[table];
  if (list) db.exec(`CREATE TABLE IF NOT EXISTS ${list}_changes(seq INTEGER PRIMARY KEY, before, after)`);
  for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    const old = event === 'INSERT' ? '' : 'old';
    const next = event === 'DELETE' ? '' : 'new';
    db.exec(`CREATE TRIGGER ${table}_history_${event} AFTER ${event} ON ${table} BEGIN
      ${old ? mark(table, 'old') : ''}
      ${next ? mark(table, 'new') : ''}
      ${change(table, old, next)} END`);
    if (table !== 'intents') continue;
    const refresh = (source: string, condition: string) => {
      const own = `t.intent_id=${source} AND (${condition})`;
      const venue = `t.position_id=(SELECT position_id FROM intents WHERE id=${source}) AND t.open_intent_id=${source} AND (${condition})`;
      return mark('fills', 't', `FROM fills t WHERE ${own}`) + mark('venue_closes', 't', `FROM venue_closes t WHERE ${venue}`)
        + change('fills', 't', 't', `FROM fills t WHERE ${own}`)
        + change('venue_closes', 't', 't', `FROM venue_closes t WHERE ${venue}`);
    };
    const dependent = "new.kind='open' AND t.subject IN ('position:'||new.position_id,'position-stops:'||new.position_id)";
    const closes = "new.kind='open' AND t.position_id=new.position_id AND t.kind='close'";
    if (event === 'UPDATE') db.exec(`CREATE TRIGGER fill_symbols AFTER UPDATE OF payload ON intents
      WHEN old.payload IS NOT new.payload BEGIN
      ${refresh('new.id','1')}
      ${mark('intents', 't', `FROM intents t WHERE ${dependent}`)}
      ${mark('fills', 't', `FROM fills t WHERE ${closes}`)}
      ${change('fills','t','t',`FROM fills t WHERE ${closes}`)}
      ${change('intents','t','t',`FROM intents t WHERE ${dependent}`)}
      END`);
    const changed = ['intent_id','strategy_id','plan_seq','entry_condition','conviction','exit_reason','git_head','risk_config_sha256','planner_config_sha256']
      .map(k => `old.${k} IS NOT new.${k}`).join(' OR ');
    db.exec(`CREATE TRIGGER attribution_history_${event} AFTER ${event} ON attributions ${old && next ? `WHEN ${changed}` : ''} BEGIN
      ${old ? refresh('old.intent_id', next ? 'old.intent_id<>new.intent_id' : '1') : ''}
      ${next ? refresh('new.intent_id','1') : ''} END`);
  }
}

// The store's side, on the trading connection: the triggers and notes of changed rows, and the
// read-only connection search matches on.
export function historyIndex(db: DatabaseSync, ...tables: Table[]) {
  const file = () => String(db.prepare('PRAGMA database_list').get()!.file);
  const hasTable = (on: DatabaseSync, schema: string, name: string) => !!on.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name=?`).get(name);
  const noted = () => hasTable(db, 'main', 'history_store');
  let matching: DatabaseSync | undefined;
  // Read-only, so nothing search does can take a store's write lock, and apart from the trading
  // connection, so a fault in the index file never reaches a trading write.
  function reader() {
    if (matching) return matching;
    const next = new DatabaseSync(file(), { readOnly: true, timeout: 5000 });
    try {
      next.prepare('ATTACH DATABASE ? AS search').run(indexFile(file()));
    } catch (error) {
      next.close();
      throw error;
    }
    cacheStatements(next);
    return matching = next;
  }
  // Adds the triggers once. A store whose writes have had to drop them keeps search off.
  // It runs on the engine's thread ahead of the next request, which may be HALT, so it never waits for
  // another writer: a busy store is left for the next start.
  function install() {
    if (noted()) return;
    if (hasTable(db, 'main', 'history_off')) throw new Error('A trading write failed until history search was removed from its store.');
    const wait = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout);
    db.exec('PRAGMA busy_timeout=0');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(`CREATE TABLE history_store(generation TEXT);
        INSERT INTO history_store VALUES(hex(randomblob(8)));
        CREATE TABLE history_dirty(seq INTEGER PRIMARY KEY AUTOINCREMENT, name, id);
        CREATE INDEX history_dirty_row ON history_dirty(name,id)`);
      for (const table of tables) installTriggers(db, table);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if ((error as { errcode?: number }).errcode !== 5) throw error;
    } finally { db.exec(`PRAGMA busy_timeout=${wait}`); }
  }
  // The index was built for this install of the triggers.
  function installed() {
    if (!noted() || !existsSync(indexFile(file()))) return false;
    const on = reader();
    return hasTable(on, 'search', 'indexed_state')
      && !!on.prepare('SELECT 1 FROM indexed_state WHERE generation=(SELECT generation FROM history_store)').get();
  }
  const ready = () => installed() && !reader().prepare('SELECT 1 FROM history_progress WHERE through IS NOT NULL').get();
  // One snapshot of the store and its index. The index's is taken first, so every row changed after
  // the index was read is still listed as changed.
  function snapshot<T>(query: () => T) {
    const on = reader();
    if (on.isTransaction) return query();
    on.exec('BEGIN');
    try {
      on.prepare('SELECT seq FROM indexed_state').get();
      return query();
    } finally { on.exec('ROLLBACK'); }
  }
  // Where there is no change log to read, the position is below zero and moves with every write, so
  // rows read on either side of a write are never taken to be of one state.
  const untracked = () => -1 - Number(db.prepare('SELECT total_changes() + data_version AS n FROM pragma_data_version').get()!.n);
  function revision(list: LongList) {
    try {
      if (noted()) return Number(db.prepare(`SELECT max(seq) AS seq FROM ${list}_changes`).get()!.seq);
    } catch { /* A damaged change log costs the panel its partial re-reads, never its state or HALT's answer. */ }
    return untracked();
  }
  // null when the changes since a position cannot be told, so the whole list is read again.
  function changes(list: LongList, since: number) {
    try {
      if (!noted()) return null;
      const rows = db.prepare(`SELECT * FROM ${list}_changes WHERE seq>? ORDER BY seq`).all(since);
      if (rows.length && rows[0].seq !== since + 1) return null;
      const key = (value: unknown) => JSON.parse(String(value)) as string[] | number | null;
      return rows.map(row => ({ before: key(row.before), after: key(row.after) }));
    } catch { return null; }
  }
  function read<T>(query: () => T) {
    if (db.isTransaction) return query();
    db.exec('BEGIN');
    try { return query(); } finally { db.exec('ROLLBACK'); }
  }
  function close() {
    matching?.close();
    matching = undefined;
  }
  return { install, ready, revision, changes, read, snapshot, reader, close, tables, file, get installed() { return installed(); } };
}

// Builds the index from a read-only view of the store and writes only the index file, so it never
// holds a lock a trading write waits for.
export function historyIndexer(file: string, tables: Table[]) {
  const source = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  source.function('fold', { deterministic: true }, text => foldText(String(text)));
  const target = new DatabaseSync(indexFile(file), { timeout: 5000 });
  // A lost commit takes its own progress with it, so index work needs no flush of its own.
  target.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
  const has = (on: DatabaseSync, name: string) => !!on.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
  // A delete can leave an FTS5 tombstone's id, past 2^53, as the connection's last insert id, which
  // Node 26 refuses to report as a number.
  const write = (sql: string) => {
    const statement = target.prepare(sql);
    statement.setReadBigInts(true);
    return statement;
  };
  const generation = () => has(source, 'history_store') ? source.prepare('SELECT generation FROM history_store').get()!.generation as string : null;
  const pending = () => has(target, 'history_progress')
    ? target.prepare('SELECT name,through FROM history_progress WHERE through IS NOT NULL LIMIT 1').get() : undefined;
  const passed = () => Number(target.prepare('SELECT seq FROM indexed_state').get()!.seq);
  const changed = () => !!source.prepare('SELECT 1 FROM history_dirty NOT INDEXED WHERE seq>? LIMIT 1').get(passed());

  function start(current: string) {
    for (const table of tables) if (words[table]) target.exec(`DROP TABLE IF EXISTS ${table}_fts`);
    target.exec(`DROP TABLE IF EXISTS indexed_state; DROP TABLE IF EXISTS history_progress;
      CREATE TABLE indexed_state(generation TEXT, seq INTEGER);
      CREATE TABLE history_progress(name TEXT PRIMARY KEY, through INTEGER)`);
    write('INSERT INTO indexed_state VALUES(?,0)').run(current);
    for (const table of tables) {
      if (!words[table]) continue;
      target.exec(`CREATE VIRTUAL TABLE ${table}_fts USING fts5(words,content='',contentless_delete=1,detail=none,prefix='1 2 3 4 5 6 7 8')`);
      write('INSERT INTO history_progress VALUES(?,?)').run(table, source.prepare(`SELECT max(rowid) AS id FROM ${table}`).get()!.id);
    }
  }
  function add(table: Table, where: string, ...values: (string | number)[]) {
    const insert = write(`INSERT OR REPLACE INTO ${table}_fts(rowid,words) VALUES(?,?)`);
    for (const row of source.prepare(select(table, where)).all(...values)) insert.run(row.id as number, row.words as string);
  }
  function backfill(row: Record<string, unknown>) {
    const table = row.name as Table;
    if (!tables.includes(table)) throw new Error("Invalid history progress.");
    const through = row.through as number;
    const first = source.prepare(`SELECT min(rowid) AS id FROM (SELECT rowid FROM ${table} WHERE rowid<=? ORDER BY rowid DESC LIMIT ${table === 'session_plans' ? 16 : 128})`).get(through)!.id as number | null;
    if (first !== null) add(table, 't.rowid BETWEEN ? AND ? ORDER BY t.rowid', first, through);
    write('UPDATE history_progress SET through=? WHERE name=?')
      .run(first === null ? null : source.prepare(`SELECT max(rowid) AS id FROM ${table} WHERE rowid<?`).get(first)!.id, table);
  }
  function refresh() {
    const rows = source.prepare('SELECT seq,name,id FROM history_dirty NOT INDEXED WHERE seq>? ORDER BY seq LIMIT 128').all(passed());
    for (const table of new Set(rows.map(row => row.name as Table))) {
      if (!tables.includes(table)) throw new Error("Invalid history change.");
      const ids = JSON.stringify(rows.filter(row => row.name === table).map(row => row.id));
      const listed = 'IN (SELECT value FROM json_each(?))';
      write(`DELETE FROM ${table}_fts WHERE rowid ${listed}`).run(ids);
      add(table, `t.rowid ${listed}`, ids);
    }
    if (rows.length) write('UPDATE indexed_state SET seq=?').run(rows.at(-1)!.seq as number);
  }
  // One bounded piece of work: a fresh start, a backfill batch, or changed rows. True while work
  // may remain.
  function step() {
    const current = generation();
    if (current === null) return false;
    const built = has(target, 'indexed_state') && target.prepare('SELECT generation FROM indexed_state').get()!.generation === current;
    if (built && !pending() && !changed()) return false;
    try {
      target.exec('BEGIN IMMEDIATE');
      source.exec('BEGIN');
      if (!built) start(current);
      else {
        const row = pending();
        if (row) backfill(row);
        else refresh();
      }
      target.exec('COMMIT');
    } catch (error) {
      if (target.isTransaction) target.exec('ROLLBACK');
      if ((error as { errcode?: number }).errcode !== 5) throw error;
    } finally {
      if (source.isTransaction) source.exec('ROLLBACK');
    }
    return true;
  }
  return { step, close: () => { source.close(); target.close(); } };
}

// The rows that may hold the words: the indexed hits, and rows changed since they were indexed.
// The caller checks each row's own words. Reads the search connection.
const unindexed = 'history_dirty NOT INDEXED WHERE name=? AND seq>(SELECT seq FROM indexed_state)';

export function candidates(db: DatabaseSync, table: Table, match: string) {
  const changed = db.prepare(`SELECT 1 FROM ${unindexed} LIMIT 1`).get(table);
  return `SELECT rowid FROM ${table}_fts(${match})` + (changed ? ` UNION ALL SELECT id FROM ${unindexed.replace('?', `'${table}'`)}` : '');
}

export function sequenceRows(db: DatabaseSync, table: 'risk_events' | 'loop_events' | 'session_plans', limit: number, from: number, after: number, match?: string) {
  // With nothing waiting to be indexed, walking the hits themselves is the fast path.
  const changed = match && db.prepare(`SELECT 1 FROM ${unindexed} LIMIT 1`).get(table);
  const key = match && !changed ? 'hit.rowid' : 'seq';
  const source = !match || changed ? `${table} t` : `${table}_fts(?) hit CROSS JOIN ${table} t ON t.seq=hit.rowid`;
  const among = changed ? `seq IN (${candidates(db, table, '?')}) AND ` : '';
  return db.prepare(`SELECT t.* FROM ${source} WHERE ${among}${key}<=? AND ${key}>? ORDER BY ${key} DESC LIMIT ?`)
    .all(...(match ? [match] : []), from, after, limit);
}
