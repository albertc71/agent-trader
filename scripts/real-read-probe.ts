import { parseArgs } from 'node:util';
import { probeRealAccount } from '../src/broker/adapters/etoro/real-read-probe.ts';
import { usable } from '../src/keystore.ts';
import { openPrivateOutput } from './private-probe-output.ts';

const usage = 'Usage: npm run probe:real-read -- --out <new private JSON file>';

async function run(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ options: { out: { type: 'string' }, help: { type: 'boolean' } } }));
  } catch {
    console.error(usage);
    return 2;
  }
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (!values.out) {
    console.error(usage);
    return 2;
  }

  const app = process.env.ETORO_REAL_READ_PUBLIC_KEY;
  const user = process.env.ETORO_REAL_READ_PRIVATE_KEY;
  delete process.env.ETORO_REAL_READ_PUBLIC_KEY;
  delete process.env.ETORO_REAL_READ_PRIVATE_KEY;
  if (!usable(app) || !usable(user)) {
    console.error('Supply the Real Read pair through the process environment. No request was sent.');
    return 2;
  }

  let output;
  try {
    output = await openPrivateOutput(values.out);
  } catch {
    console.error('Could not create a new private result file. No request was sent.');
    return 2;
  }
  try {
    const report = await probeRealAccount({ app, user });
    await output.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.complete ? 0 : 1;
  } finally {
    await output.close();
  }
}

async function runDiagnostic(argument: string): Promise<number> {
  const { openProbeTrace, privateProbePath } = await import('./private-probe-trace.ts');
  const tracePath = privateProbePath(argument);
  const trace = await openProbeTrace(tracePath);
  try {
    let values;
    let outputPath: string;
    try {
      ({ values } = parseArgs({ args: process.argv.slice(3), options: { out: { type: 'string' }, help: { type: 'boolean' } } }));
      if (values.help) {
        await trace.line('ARGS_HELP');
        await trace.finish();
        console.log(usage);
        return 0;
      }
      if (!values.out) throw new Error('Missing output');
      outputPath = privateProbePath(values.out);
      if (process.platform === 'win32' ? outputPath.toLowerCase() === tracePath.toLowerCase() : outputPath === tracePath) throw new Error('Files must differ');
    } catch {
      await trace.line('ARGS_REJECTED');
      await trace.finish();
      console.error(usage);
      return 2;
    }
    await trace.line('ARGS_OK');
    const app = process.env.ETORO_REAL_READ_PUBLIC_KEY;
    const user = process.env.ETORO_REAL_READ_PRIVATE_KEY;
    delete process.env.ETORO_REAL_READ_PUBLIC_KEY;
    delete process.env.ETORO_REAL_READ_PRIVATE_KEY;
    if (!usable(app) || !usable(user)) {
      await trace.line('READ_PAIR_UNUSABLE');
      await trace.finish();
      console.error('Supply the Real Read pair through the process environment. No request was sent.');
      return 2;
    }
    await trace.line('READ_PAIR_PRESENT');
    let output;
    try { output = await openPrivateOutput(outputPath); } catch {
      await trace.line('PRIVATE_OUT_REFUSED');
      await trace.finish();
      console.error('Could not create a new private result file. No request was sent.');
      return 2;
    }
    let outputClosed = false;
    try {
      await trace.line('PRIVATE_OUT_READY');
      const report = await probeRealAccount({ app, user }, () => trace.start(), () => trace.line('PROBE_ENTER'));
      try {
        await output.write(`${JSON.stringify(report, null, 2)}\n`);
        await output.close(true);
        outputClosed = true;
      } catch (error) {
        await trace.line('OUTPUT_FAILED');
        await trace.finish();
        throw error;
      }
      await trace.line('OUTPUT_COMPLETE');
      await trace.finish();
      return report.complete ? 0 : 1;
    } finally { if (!outputClosed) await output.close(); }
  } finally { await trace.close(); }
}

try {
  const leading = process.argv[2];
  process.exitCode = leading?.startsWith('--diagnostics-out=')
    ? await runDiagnostic(leading.slice('--diagnostics-out='.length)) : await run();
} catch {
  console.error('The Real read probe could not finish. Check the private result file before any rerun.');
  process.exitCode = 1;
}
