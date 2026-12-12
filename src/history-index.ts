import type { DatabaseSync } from 'node:sqlite';
import { foldText } from './fold-text.ts';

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

function put(table: Table, where: string) {
  const id = table === 'fills' ? 't.intent_id' : table === 'venue_closes' ? 't.open_intent_id' : '';
  return `INSERT OR REPLACE INTO ${table}_fts(rowid,words)
    SELECT t.rowid, fold(concat_ws(' ',${words[table]})) FROM ${table} t
    ${id ? `JOIN intents i ON i.id=${id} LEFT JOIN attributions a ON a.intent_id=${id}` : ''} WHERE ${where};`;
}

// Triggers run inside trading writes, so they only note which rows changed, in tables with no
// constraint to refuse a row. Reading and indexing the words happens later, on the indexer's connection.
function mark(table: Table, row: string, from = '') {
  return words[table] ? `INSERT INTO history_dirty SELECT '${table}',${row}.rowid ${from};` : '';
}

function change(table: Table, old: string, next: string, from = '') {
  const list = lists[table];
  if (!list) return '';
  const sort = table === 'venue_closes' ? "json_array($.closed_at,'venue:'||$.position_id)" : sorts[list];
  const key = (name: string) => name ? sort.replaceAll('$', name) : 'NULL';
  return `INSERT INTO ${list}_changes(before,after) SELECT ${key(old)},${key(next)} ${from};
    DELETE FROM ${list}_changes WHERE seq <= (SELECT max(seq)-128 FROM ${list}_changes);`;
}

function install(db: DatabaseSync, table: Table) {
  const list = lists[table];
  if (list) db.exec(`CREATE TABLE IF NOT EXISTS ${list}_changes(seq INTEGER PRIMARY KEY, before, after)`);
  if (words[table]) db.exec(`CREATE VIRTUAL TABLE ${table}_fts USING fts5(words,content='',contentless_delete=1,detail=none,prefix='1 2 3 4 5 6 7 8');
    INSERT INTO history_progress SELECT '${table}',max(rowid) FROM ${table}`);
  for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    const old = event === 'INSERT' ? '' : 'old';
    const next = event === 'DELETE' ? '' : 'new';
    db.exec(`CREATE TRIGGER ${table}_history_${event} AFTER ${event} ON ${table} BEGIN
      ${old && words[table] ? `INSERT INTO history_dirty VALUES('${table}',old.rowid);` : ''}
      ${next && words[table] ? `INSERT INTO history_dirty VALUES('${table}',new.rowid);` : ''}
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

export function historyIndex(db: DatabaseSync, ...tables: Table[]) {
  db.function('fold', { deterministic: true }, text => foldText(String(text)));
  function hasIndex() {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_progress'").get();
  }
  function ready() {
    return hasIndex() && !db.prepare('SELECT 1 FROM history_progress WHERE through IS NOT NULL').get();
  }
  const dirty = () => !!db.prepare('SELECT 1 FROM history_dirty LIMIT 1').get();
  // One bounded piece of work in its own transaction: install, a backfill batch, or changed rows.
  // True while work remains. A failure rolls back and leaves the trading tables as they are.
  function step() {
    if (db.isTransaction) return true;
    // Looking first keeps the write lock, which trading writes need too, for passes that have work.
    if (ready() && !dirty()) return false;
    try {
      db.exec('BEGIN IMMEDIATE');
      if (!hasIndex()) {
        db.exec(`CREATE TABLE history_progress(name TEXT PRIMARY KEY, through INTEGER);
          CREATE TABLE history_dirty(name, id)`);
        for (const table of tables) install(db, table);
      } else if (!backfill()) refresh();
      db.exec('COMMIT');
      return !ready() || dirty();
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if ((error as { errcode?: number }).errcode === 5) return true;
      throw error;
    }
  }
  function backfill() {
    const row = db.prepare('SELECT name,through FROM history_progress WHERE through IS NOT NULL LIMIT 1').get();
    if (!row) return false;
    const table = row.name as Table;
    if (!tables.includes(table)) throw new Error("Invalid history progress.");
    const first = db.prepare(`SELECT min(rowid) AS id FROM (SELECT rowid FROM ${table} WHERE rowid<=? ORDER BY rowid DESC LIMIT ${table === 'session_plans' ? 16 : 128})`).get(row.through)!.id;
    if (first !== null) db.prepare(put(table, 't.rowid BETWEEN ? AND ? ORDER BY t.rowid')).run(first, row.through);
    db.prepare(`UPDATE history_progress SET through=(SELECT max(rowid) FROM ${table} WHERE rowid<?) WHERE name=?`).run(first, table);
    return true;
  }
  function refresh() {
    const table = db.prepare('SELECT name FROM history_dirty LIMIT 1').get()?.name as Table | undefined;
    if (!table) return;
    if (!tables.includes(table)) throw new Error("Invalid history change.");
    const ids = JSON.stringify(db.prepare('SELECT DISTINCT id FROM history_dirty WHERE name=? LIMIT ?')
      .all(table, table === 'session_plans' ? 16 : 128).map(row => row.id));
    const listed = 'IN (SELECT value FROM json_each(?))';
    db.prepare(`DELETE FROM ${table}_fts WHERE rowid ${listed}`).run(ids);
    db.prepare(put(table, `t.rowid ${listed}`)).run(ids);
    db.prepare(`DELETE FROM history_dirty WHERE name=? AND id ${listed}`).run(table, ids);
  }
  // Where there is no change log to read, the position is below zero and moves with every write, so
  // rows read on either side of a write are never taken to be of one state.
  const untracked = () => -1 - Number(db.prepare('SELECT total_changes() + data_version AS n FROM pragma_data_version').get()!.n);
  function revision(list: LongList) {
    try {
      if (hasIndex()) return Number(db.prepare(`SELECT max(seq) AS seq FROM ${list}_changes`).get()!.seq);
    } catch { /* A damaged change log costs the panel its partial re-reads, never its state or HALT's answer. */ }
    return untracked();
  }
  // null when the changes since a position cannot be told, so the whole list is read again.
  function changes(list: LongList, since: number) {
    try {
      if (!hasIndex()) return null;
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
  return { step, ready, revision, changes, read, tables, file: () => String(db.prepare('PRAGMA database_list').get()!.file), get installed() { return hasIndex(); } };
}

// The rows that may hold the words: the indexed hits, and rows changed since they were indexed.
// The caller checks each row's own words.
export function candidates(db: DatabaseSync, table: Table, match: string) {
  const changed = db.prepare('SELECT 1 FROM history_dirty WHERE name=? LIMIT 1').get(table);
  return `SELECT rowid FROM ${table}_fts(${match})` + (changed ? ` UNION ALL SELECT id FROM history_dirty WHERE name='${table}'` : '');
}

export function sequenceRows(db: DatabaseSync, table: 'risk_events' | 'loop_events' | 'session_plans', limit: number, from: number, after: number, match?: string) {
  // With nothing waiting to be indexed, walking the hits themselves is the fast path.
  const changed = match && db.prepare('SELECT 1 FROM history_dirty WHERE name=? LIMIT 1').get(table);
  const key = match && !changed ? 'hit.rowid' : 'seq';
  const source = !match || changed ? `${table} t` : `${table}_fts(?) hit CROSS JOIN ${table} t ON t.seq=hit.rowid`;
  const among = changed ? `seq IN (${candidates(db, table, '?')}) AND ` : '';
  return db.prepare(`SELECT t.* FROM ${source} WHERE ${among}${key}<=? AND ${key}>? ORDER BY ${key} DESC LIMIT ?`)
    .all(...(match ? [match] : []), from, after, limit);
}
