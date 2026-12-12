// What an engine process tells the watchdog that started it. at is the engine's own clock in
// milliseconds, the recording's on recorded answers, so the watchdog reads the day and sessions the
// engine trades in.
import { BEAT_EVERY_MS } from './supervisor.ts';

export type EngineMessage =
  // The engine is up: its data folder and lock are taken and, for npm start, its dashboard listens on port.
  | { type: 'ready'; at: number; dataDir: string; label: string; port?: number }
  | { type: 'beat'; at: number }
  | { type: 'stopping' };

export function engineMessage(value: unknown): EngineMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  if (message.type === 'stopping') return { type: 'stopping' };
  if (typeof message.at !== 'number' || !Number.isFinite(message.at)) return null;
  if (message.type === 'beat') return { type: 'beat', at: message.at };
  if (message.type !== 'ready' || typeof message.dataDir !== 'string' || typeof message.label !== 'string') return null;
  if (message.port !== undefined && (typeof message.port !== 'number' || !Number.isInteger(message.port))) return null;
  return { type: 'ready', at: message.at, dataDir: message.dataDir, label: message.label, ...(message.port !== undefined ? { port: message.port } : {}) };
}

// The heartbeat comes from the engine process's own timer, so it stops when that process is frozen,
// stuck in a loop or gone, and goes on through a tick that waits on a slow answer, such as a model's.
// The timer does not keep the process alive.
export function beatEvery(send: (message: EngineMessage) => void, clock: () => number): () => void {
  const timer = setInterval(() => send({ type: 'beat', at: clock() }), BEAT_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
