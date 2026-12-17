// Inspect the local journal or release a hold after checking the order at the broker. Sends nothing.
//   npm run orders -- list
//   npm run orders -- resolve <intent id> --reason "<what the broker showed>" --confirm [--operator <name>]
//   npm run orders -- audit
// Options: --engine ibkr-paper|saxo-sim (omit for eToro), --data <folder> (default: the engine's folder).
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { IBKR_PAPER_DEFAULTS } from '../src/broker/adapters/ibkr/paper-engine.ts';
import { SAXO_SIM_DEFAULTS } from '../src/broker/adapters/saxo/venue.ts';
import { storeOwner } from '../src/environment.ts';
import { acquireEngineLock } from '../src/loop/engine-lock.ts';
import { openJournal, openPracticeJournalForOperator, stuckReason } from '../src/orders/journal.ts';

const { values, positionals, tokens } = parseArgs({ allowPositionals: true, tokens: true, options: {
  engine: { type: 'string' }, data: { type: 'string' }, reason: { type: 'string' },
  operator: { type: 'string' }, confirm: { type: 'boolean', default: false } } });
const [command, ...rest] = positionals;

function practiceEngine(name?: string) {
  switch (name) {
    case undefined: return undefined;
    case 'ibkr-paper': return { ...IBKR_PAPER_DEFAULTS, label: 'IBKR paper' };
    case 'saxo-sim': return { ...SAXO_SIM_DEFAULTS, label: 'Saxo Sim' };
    default: throw new Error('--engine must be ibkr-paper or saxo-sim; omit it for eToro');
  }
}

const engine = practiceEngine(values.engine);
if (engine) {
  for (const name of ['engine', 'data']) {
    if (tokens.filter(t => t.kind === 'option' && t.name === name).length > 1) throw new Error(`Specify --${name} only once`);
  }
  if (rest.length > (command === 'resolve' ? 1 : 0)) throw new Error('Unexpected extra argument');
}
const dataDir = values.data ?? engine?.dataDir ?? 'data';
const path = join(dataDir, 'orders.sqlite');
const owner = engine?.owner ?? storeOwner(path);
const journal = engine
  ? openPracticeJournalForOperator(path, engine.owner, command === 'resolve' ? 'resolve' : 'read')
  : openJournal(path, undefined, { recoverSaved: false, recoverOwnBook: owner === 'real' || owner === 'real-recorded' });
try {
  const venue = engine?.label ?? 'eToro';
  if (engine) console.log(`${venue} journal: ${path}`);
  switch (command) {
    case 'list': {
      const open = journal.unresolved();
      if (open.length === 0) console.log('No unresolved intents.');
      for (const intent of open) {
        const stuck = stuckReason(intent, engine?.owner);
        const held = engine && intent.state === 'saved' ? 'send not yet answered' : 'settles by lookup';
        console.log(`${intent.id} ${intent.kind} ${intent.subject} ${intent.state} order ${intent.orderId ?? '-'} updated ${intent.updatedAt}`);
        console.log(`  ${stuck ? `RESOLVABLE: ${stuck}` : `${held}; not resolvable by hand`}${intent.detail ? ` | ${intent.detail}` : ''}`);
      }
      const awaiting = journal.awaitingCloseRecord();
      const polling = new Set(awaiting.map(intent => intent.id));
      for (const intent of owner === 'demo' ? journal.untimedCloses() : awaiting) {
        const reason = polling.has(intent.id) ? 'close record not yet read from its trade history'
          : 'buys held until the journal confirms the units and final close time';
        console.log(`position ${intent.positionId} closed at ${venue}, ${reason} (buy ${intent.id}, order ${intent.orderId ?? '-'})`);
      }
      break;
    }
    case 'resolve': {
      const id = rest[0];
      if (!id) throw new Error('Name the intent id to resolve');
      if (!values.reason?.trim()) throw new Error(`--reason is required: say what ${venue} showed for this order`);
      if (!values.confirm) throw new Error('--confirm is required: resolving frees the stock or position for new orders');
      const operator = values.operator ?? userInfo().username;
      // A reference lookup already in flight at Saxo could otherwise overwrite a release. Stop the
      // selected engine before freeing its hold; eToro's existing online workflow stays unchanged.
      const lock = engine && acquireEngineLock(dataDir);
      try {
        const intent = journal.operatorResolve(id, operator, values.reason);
        console.log(`RESOLVED ${intent.id} ${intent.kind} ${intent.subject}: ${intent.detail}`);
      } finally { lock?.release(); }
      break;
    }
    case 'audit': {
      const actions = journal.operatorActions();
      if (actions.length === 0) console.log('No operator actions.');
      for (const action of actions) console.log(`${action.at} ${action.action} ${action.intentId} from ${action.fromState} by ${action.operator}: ${action.reason}`);
      break;
    }
    default:
      throw new Error('Commands: list, resolve, audit');
  }
} finally {
  journal.close();
}
