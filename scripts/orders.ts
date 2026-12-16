// The order journal from the command line: list the intents still holding a stock or position and
// the closed positions whose final exit is unconfirmed, and release an intent that no
// lookup can settle after checking it in eToro. It sends nothing to eToro.
//   npm run orders -- list
//   npm run orders -- resolve <intent id> --reason "<what eToro showed>" --confirm [--operator <name>]
//   npm run orders -- audit
// Only an open or close left unknown without an order number, or a close eToro ended part-filled,
// can be resolved; anything a lookup can still settle is refused. Each resolve is kept in
// operator_actions and in the intent's own history.
// Options: --data <folder> (default data).
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { storeOwner } from '../src/environment.ts';
import { openJournal, stuckReason } from '../src/orders/journal.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  data: { type: 'string', default: 'data' }, reason: { type: 'string' }, operator: { type: 'string' }, confirm: { type: 'boolean', default: false } } });
const [command, ...rest] = positionals;

// Both accounts list the rest of a split close; only Real enables its own-book recovery mode.
const path = join(values.data, 'orders.sqlite');
const owner = storeOwner(path);
const journal = openJournal(path, undefined, { recoverSaved: false, recoverOwnBook: owner === 'real' || owner === 'real-recorded' });
try {
  switch (command) {
    case 'list': {
      const open = journal.unresolved();
      if (open.length === 0) console.log('No unresolved intents.');
      for (const intent of open) {
        const stuck = stuckReason(intent);
        console.log(`${intent.id} ${intent.kind} ${intent.subject} ${intent.state} order ${intent.orderId ?? '-'} updated ${intent.updatedAt}`);
        console.log(`  ${stuck ? `RESOLVABLE: ${stuck}` : 'settles by lookup; not resolvable by hand'}${intent.detail ? ` | ${intent.detail}` : ''}`);
      }
      const awaiting = journal.awaitingCloseRecord();
      const polling = new Set(awaiting.map(intent => intent.id));
      for (const intent of owner === 'demo' ? journal.untimedCloses() : awaiting) {
        const reason = polling.has(intent.id) ? 'close record not yet read from its trade history'
          : 'buys held until the journal confirms the units and final close time';
        console.log(`position ${intent.positionId} closed at eToro, ${reason} (buy ${intent.id}, order ${intent.orderId ?? '-'})`);
      }
      break;
    }
    case 'resolve': {
      const id = rest[0];
      if (!id) throw new Error('Name the intent id to resolve');
      if (!values.reason?.trim()) throw new Error('--reason is required: say what eToro showed for this order');
      if (!values.confirm) throw new Error('--confirm is required: resolving frees the stock or position for new orders');
      const operator = values.operator ?? userInfo().username;
      const intent = journal.operatorResolve(id, operator, values.reason);
      console.log(`RESOLVED ${intent.id} ${intent.kind} ${intent.subject}: ${intent.detail}`);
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
