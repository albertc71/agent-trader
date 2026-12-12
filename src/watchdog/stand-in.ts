// A stand-in engine for the watchdog's tests: a real child process that speaks the engine's side of
// the watchdog's messages and does what its test tells it, places nothing and calls nothing.
// Arguments: the data folder, the engine-clock time of its ready report in milliseconds, then either
// fail, to exit before it is ready as a refused start does, or the engine's own arguments, such as --port.
// Each start adds a line to starts.jsonl in the data folder with its process number, its arguments and
// whether HALT was on in that folder as it started.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [dataDir, readyAt, ...rest] = process.argv.slice(2);
mkdirSync(dataDir, { recursive: true });
appendFileSync(join(dataDir, 'starts.jsonl'), `${JSON.stringify({ pid: process.pid, args: rest, halt: existsSync(join(dataDir, 'HALT')) })}\n`);
if (rest[0] === 'fail') process.exit(1);

const portAt = rest.indexOf('--port');
// A start on port 0 reports the port it would have been given, as the real engine does once it listens.
const port = portAt >= 0 && rest[portAt + 1] !== '0' ? Number(rest[portAt + 1]) : 43_210;
process.send!({ type: 'ready', at: Number(readyAt), dataDir, label: 'Demo', port });

process.on('message', (message: unknown) => {
  if (message === 'shutdown') process.exit(0);
  const command = message as { do?: string; at?: number };
  if (command.do === 'beat') process.send!({ type: 'beat', at: command.at });
  if (command.do === 'crash') process.exit(1);
  // As the real engine does on its own Ctrl+C: it says so, then leaves with 0.
  if (command.do === 'stop-self') process.send!({ type: 'stopping' }, () => process.exit(0));
  // It says it hangs once the message has left, so a test knows the heartbeat has stopped.
  if (command.do === 'hang') process.send!({ type: 'hanging' }, () => { for (;;); });
});
