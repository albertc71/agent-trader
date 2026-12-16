// The subscription routes beside claude-cli: each runs an installed CLI on the person's own plan.
import { assertNoSaxoDataForModel } from '../broker/model-fence.ts';
import type { SubscriptionCli } from '../llm/models.ts';
import { antigravityState, installedAntigravity, sendWithAntigravityCli } from './antigravity-cli.ts';
import type { CliProgram, CliResult, CliSendSpec, CliState } from './cli-process.ts';
import { codexState, installedCodex, sendWithCodexCli } from './codex-cli.ts';
import { grokState, installedGrok, sendWithGrokCli } from './grok-cli.ts';

export type PlanCli = Exclude<SubscriptionCli, 'claude-cli'>;

export interface PlanCliRoute {
  name: string;
  installed: (env?: NodeJS.ProcessEnv) => CliProgram | null;
  state: (program: CliProgram | null | undefined, signal?: AbortSignal) => Promise<CliState>;
  send: (program: CliProgram, spec: CliSendSpec) => Promise<CliResult>;
}

export const PLAN_CLIS: Record<PlanCli, PlanCliRoute> = {
  'codex-cli': { name: 'Codex CLI', installed: installedCodex, state: codexState, send: sendWithCodexCli },
  'grok-cli': { name: 'Grok CLI', installed: installedGrok, state: grokState, send: sendWithGrokCli },
  'antigravity-cli': { name: 'Antigravity CLI', installed: installedAntigravity, state: antigravityState, send: sendWithAntigravityCli },
};

export function isPlanCli(provider: string): provider is PlanCli {
  return Object.hasOwn(PLAN_CLIS, provider);
}

export type SendPlanCli = (provider: PlanCli, program: CliProgram, spec: CliSendSpec) => Promise<CliResult>;

export const sendPlanCli: SendPlanCli = (provider, program, spec) => {
  assertNoSaxoDataForModel(spec, `${provider} request`);
  return PLAN_CLIS[provider].send(program, spec);
};

// Each CLI runs one call at a time across this process: the planner asks for several agents at
// once, and a plan's CLI holds one sign-in whose usage limits and saved state assume one user.
// Each call's place in line is the tail it leaves behind, settled only after every call before
// it; a tail is never removed, since a call that gives up its place still holds the line behind
// the calls ahead of it.
const running = new Map<PlanCli, Promise<void>>();

export async function oneAtATime<T>(provider: PlanCli, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const before = running.get(provider) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = before.then(() => mine);
  running.set(provider, tail);
  try {
    if (signal) {
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('call cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await Promise.race([before, aborted]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    } else {
      await before;
    }
    return await work();
  } finally {
    release();
  }
}
