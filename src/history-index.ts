import type { DatabaseSync } from 'node:sqlite';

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
    SELECT t.rowid, concat_ws(' ',${words[table]}) FROM ${table} t
    ${id ? `JOIN intents i ON i.id=${id} LEFT JOIN attributions a ON a.intent_id=${id}` : ''} WHERE ${where};`;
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
      ${old && words[table] ? `DELETE FROM ${table}_fts WHERE rowid=old.rowid;` : ''}
      ${next && words[table] ? put(table, 't.rowid=new.rowid') : ''}
      ${change(table, old, next)} END`);
    if (table !== 'intents') continue;
    const refresh = (source: string, condition: string) => {
      const own = `t.intent_id=${source} AND (${condition})`;
      const venue = `t.position_id=(SELECT position_id FROM intents WHERE id=${source}) AND t.open_intent_id=${source} AND (${condition})`;
      return put('fills', own) + put('venue_closes', venue)
        + change('fills', 't', 't', `FROM fills t WHERE ${own}`)
        + change('venue_closes', 't', 't', `FROM venue_closes t WHERE ${venue}`);
    };
    if (event === 'UPDATE') db.exec(`CREATE TRIGGER fill_symbols AFTER UPDATE OF payload ON intents
      WHEN (old.payload->>'symbol') IS NOT (new.payload->>'symbol') BEGIN
      ${refresh('new.id','1')}
      ${put('intents', "new.kind='open' AND t.subject IN ('position:'||new.position_id,'position-stops:'||new.position_id)")}
      ${put('fills', "new.kind='open' AND t.position_id=new.position_id AND t.kind='close'")}
      ${change('fills','t','t',"FROM fills t WHERE new.kind='open' AND t.position_id=new.position_id AND t.kind='close'")}
      ${change('intents','t','t',"FROM intents t WHERE new.kind='open' AND t.subject IN ('position:'||new.position_id,'position-stops:'||new.position_id)")}
      END`);
    const changed = ['intent_id','strategy_id','plan_seq','entry_condition','conviction','exit_reason','git_head','risk_config_sha256','planner_config_sha256']
      .map(k => `old.${k} IS NOT new.${k}`).join(' OR ');
    db.exec(`CREATE TRIGGER attribution_history_${event} AFTER ${event} ON attributions ${old && next ? `WHEN ${changed}` : ''} BEGIN
      ${old ? refresh('old.intent_id', next ? 'old.intent_id<>new.intent_id' : '1') : ''}
      ${next ? refresh('new.intent_id','1') : ''} END`);
  }
}

export function historyIndex(db: DatabaseSync, ...tables: Table[]) {
  let installed = false;
  function hasIndex() {
    return installed ||= !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='history_progress'").get();
  }
  function ready() {
    return hasIndex() && !db.prepare('SELECT 1 FROM history_progress WHERE through IS NOT NULL').get();
  }
  function step() {
    if (ready()) return false;
    if (db.isTransaction) return true;
    // The rebuildable index and its progress commit together. Restore durability before yielding to trading writes.
    const synchronous = db.prepare('PRAGMA synchronous').get()!.synchronous;
    // Never wait behind another writer for background work.
    db.exec('PRAGMA busy_timeout=0');
    try {
      db.exec('PRAGMA synchronous=NORMAL; BEGIN IMMEDIATE');
      if (!installed) {
        db.exec('CREATE TABLE history_progress(name TEXT PRIMARY KEY, through INTEGER)');
        for (const table of tables) install(db, table);
      } else {
        const row = db.prepare('SELECT name,through FROM history_progress WHERE through IS NOT NULL LIMIT 1').get();
        if (row) {
          const table = row.name as Table;
          if (!tables.includes(table)) throw new Error("Invalid history progress.");
          const first = db.prepare(`SELECT min(rowid) AS id FROM (SELECT rowid FROM ${table} WHERE rowid<=? ORDER BY rowid DESC LIMIT ${table === 'session_plans' ? 16 : 128})`).get(row.through)!.id;
          if (first !== null) db.prepare(put(table, 't.rowid BETWEEN ? AND ? ORDER BY t.rowid')).run(first, row.through);
          db.prepare(`UPDATE history_progress SET through=(SELECT max(rowid) FROM ${table} WHERE rowid<?) WHERE name=?`).run(first, table);
        }
      }
      db.exec('COMMIT');
      installed = true;
      return !ready();
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if ((error as { errcode?: number }).errcode === 5) return true;
      throw error;
    } finally { db.exec(`PRAGMA synchronous=${synchronous}; PRAGMA busy_timeout=5000`); }
  }
  function revision(list: LongList) {
    return hasIndex() ? Number(db.prepare(`SELECT max(seq) AS seq FROM ${list}_changes`).get()!.seq) : -1;
  }
  function changes(list: LongList, since: number) {
    if (!hasIndex()) return null;
    const rows = db.prepare(`SELECT * FROM ${list}_changes WHERE seq>? ORDER BY seq`).all(since);
    if (rows.length && rows[0].seq !== since + 1) return null;
    const key = (value: unknown) => JSON.parse(String(value)) as string[] | number | null;
    return rows.map(row => ({ before: key(row.before), after: key(row.after) }));
  }
  function read<T>(query: () => T) {
    if (db.isTransaction) return query();
    db.exec('BEGIN');
    try { return query(); } finally { db.exec('ROLLBACK'); }
  }
  return { step, ready, revision, changes, read, get installed() { return installed; } };
}

export function sequenceRows(db: DatabaseSync, table: 'risk_events' | 'loop_events' | 'session_plans', limit: number, from: number, after: number, match?: string) {
  const key = match ? 'hit.rowid' : 'seq';
  const source = match ? `${table}_fts(?) hit CROSS JOIN ${table} t ON t.seq=hit.rowid` : `${table} t`;
  return db.prepare(`SELECT t.* FROM ${source} WHERE ${key}<=? AND ${key}>? ORDER BY ${key} DESC LIMIT ?`)
    .all(...(match ? [match] : []), from, after, limit);
}
