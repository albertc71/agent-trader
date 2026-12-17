export const IBKR_MODES = ["paper", "live"] as const;
export type IbkrMode = typeof IBKR_MODES[number];

export const ibkrHaltMarker = (mode: IbkrMode) => `desktop-${mode}-halt-owed`;

export function ibkrHaltTarget(input: unknown): IbkrMode | null {
  if (typeof input !== "object" || input === null) return null;
  const { mode, command } = input as Record<string, unknown>;
  return command === "halt" && (mode === "paper" || mode === "live") ? mode : null;
}

const commands = ["start", "halt", "resume", "flatten", "approval", "plan-approval"] as const;
type Command = typeof commands[number];

type Handler = (payload: Record<string, unknown>) => unknown;

export function dispatchIbkr(engines: Record<IbkrMode, Record<Command, Handler>>, input: unknown) {
  if (typeof input !== "object" || input === null) throw new Error("Choose an IBKR engine and action.");
  const payload = input as Record<string, unknown>;
  const { mode, command } = payload;
  if (mode !== "paper" && mode !== "live") throw new Error("Unknown IBKR engine.");
  if (!commands.includes(command as Command)) throw new Error("Unknown IBKR action.");
  if (mode === "paper" && (command === "approval" || command === "plan-approval")) throw new Error("IBKR Paper does not take live order or plan approvals.");
  return engines[mode][command as Command](payload);
}
