import { parseArgs } from 'node:util';
import { probeRealAccount } from '../src/broker/adapters/etoro/real-read-probe.ts';
import { usable } from '../src/keystore.ts';
import { openPrivateOutput } from './private-probe-output.ts';
import type { openProbeTrace } from './private-probe-trace.ts';

const usage = 'Usage: npm run probe:real-read -- --out <new private JSON file>';

type Trace = Awaited<ReturnType<typeof openProbeTrace>>;

async function run(trace?: Trace, diagnosticPath?: string, privateProbePath?: (path: string) => string): Promise<number> {
  let values;
  let outputPath: string;
  try {
    ({ values } = parseArgs({ args: process.argv.slice(trace ? 3 : 2), options: { out: { type: 'string' }, help: { type: 'boolean' } } }));
    if (values.help) {
      if (trace) { await trace.line('ARGS_HELP'); await trace.finish(); }
      console.log(usage);
      return 0;
    }
    if (!values.out) throw new Error('Missing output');
    outputPath = privateProbePath ? privateProbePath(values.out) : values.out;
    if (diagnosticPath && (process.platform === 'win32' ? outputPath.toLowerCase() === diagnosticPath.toLowerCase() : outputPath === diagnosticPath)) throw new Error('Files must differ');
  } catch {
    if (trace) { await trace.line('ARGS_REJECTED'); await trace.finish(); }
    console.error(usage);
    return 2;
  }
  if (trace) await trace.line('ARGS_OK');
  const app = process.env.ETORO_REAL_READ_PUBLIC_KEY;
  const user = process.env.ETORO_REAL_READ_PRIVATE_KEY;
  delete process.env.ETORO_REAL_READ_PUBLIC_KEY;
  delete process.env.ETORO_REAL_READ_PRIVATE_KEY;
  if (!usable(app) || !usable(user)) {
    if (trace) { await trace.line('READ_PAIR_UNUSABLE'); await trace.finish(); }
    console.error('Supply the Real Read pair through the process environment. No request was sent.');
    return 2;
  }
  if (trace) await trace.line('READ_PAIR_PRESENT');
  let output: Awaited<ReturnType<typeof openPrivateOutput>>;
  try { output = await openPrivateOutput(outputPath, !!trace); } catch {
    if (trace) { await trace.line('PRIVATE_OUT_REFUSED'); await trace.finish(); }
    console.error('Could not create a new private result file. No request was sent.');
    return 2;
  }
  let closed = false;
  async function closeOutput() {
    if (!closed) { closed = true; await output.close(); }
  }
  try {
    if (trace) await trace.line('PRIVATE_OUT_READY');
    const report = await probeRealAccount({ app, user }, trace ? () => trace.start() : undefined, trace ? () => trace.line('PROBE_ENTER') : undefined);
    try {
      await output.write(`${JSON.stringify(report, null, 2)}\n`);
      await closeOutput();
    } catch (error) {
      try { await closeOutput(); } catch { /* Preserve the original write or close failure. */ }
      if (trace) { await trace.line('OUTPUT_FAILED'); await trace.finish(); }
      throw error;
    }
    if (trace) { await trace.line('OUTPUT_COMPLETE'); await trace.finish(); }
    return report.complete ? 0 : 1;
  } finally { await closeOutput(); }
}

try {
  const leading = process.argv[2];
  if (leading?.startsWith('--diagnostics-out=')) {
    const { openProbeTrace, privateProbePath } = await import('./private-probe-trace.ts');
    const path = privateProbePath(leading.slice('--diagnostics-out='.length));
    const trace = await openProbeTrace(path);
    try { process.exitCode = await run(trace, path, privateProbePath); } finally { await trace.close(); }
  } else process.exitCode = await run();
} catch {
  console.error('The Real read probe could not finish. Check the private result file before any rerun.');
  process.exitCode = 1;
}
