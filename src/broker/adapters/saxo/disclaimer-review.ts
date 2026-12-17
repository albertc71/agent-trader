import { randomUUID } from 'node:crypto';
import type { SaxoCredentials, SaxoSend } from './transport.ts';

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
export const SAXO_DISCLAIMER_TOKEN = /^[A-Za-z0-9_.+\/=-]{1,512}$/;
export const SAXO_DISCLAIMER_PATH = '/dm/v2/disclaimers';
const MAX_AGE = 10 * 60_000;

export type DisclaimerCondition = { label: string } & ({ type: 'Checkbox' } | { type: 'UserInput'; text: string });
export type DisclaimerNotice = {
  id: string;
  title: string;
  body: string;
  blocking: boolean;
  acceptLabel: string | null;
  conditions: DisclaimerCondition[];
};

export function isDisclaimerResponse(value: unknown): boolean {
  const body = object(value);
  return !!body && Object.keys(body).every(key => ['DisclaimerContext', 'DisclaimerToken', 'ResponseType', 'UserInput'].includes(key)) &&
    typeof body.DisclaimerContext === 'string' && SAXO_DISCLAIMER_TOKEN.test(body.DisclaimerContext) &&
    typeof body.DisclaimerToken === 'string' && SAXO_DISCLAIMER_TOKEN.test(body.DisclaimerToken) &&
    body.ResponseType === 'Accepted' && (body.UserInput === undefined || typeof body.UserInput === 'string' && body.UserInput.length <= 1024);
}

function parseNotice(value: unknown): (DisclaimerNotice & { token: string }) | null {
  const row = object(value);
  if (!row || typeof row.DisclaimerToken !== 'string' || !SAXO_DISCLAIMER_TOKEN.test(row.DisclaimerToken) ||
      typeof row.Title !== 'string' || typeof row.Body !== 'string') return null;
  const blocking = row.IsBlocking === true;
  const conditions: DisclaimerCondition[] = [];
  // The renderer also checks the inert DOM after copying. Refuse unsupported active markup
  // here so a caller cannot bypass that check by asserting it read an empty notice.
  const text = row.Body.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '')
    .replace(/&(?:nbsp|ensp|emsp|thinsp|zwnj|zwj|ZeroWidthSpace|#\d+|#x[0-9a-f]+);/gi, '').trim();
  const forbidden = /<\s*(?:script|style|template|iframe|object|svg|math|noscript|textarea|xmp)\b/i.test(row.Body);
  let supported = Boolean(text) && !forbidden && Array.isArray(row.Conditions) && row.IsBlocking === false;
  for (const value of Array.isArray(row.Conditions) ? row.Conditions : []) {
    const condition = object(value);
    if (!condition || typeof condition.Label !== 'string' || !condition.Label.trim()) { supported = false; continue; }
    if (condition.Type === 'Checkbox') conditions.push({ type: 'Checkbox', label: condition.Label });
    else if (condition.Type === 'UserInput' && typeof condition.InputText === 'string' && condition.InputText.trim() && condition.InputText.length <= 1024) {
      conditions.push({ type: 'UserInput', label: condition.Label, text: condition.InputText });
    } else supported = false;
  }
  // The broker response accepts a single UserInput string. Do not guess a protocol for multiple inputs.
  if (conditions.filter(condition => condition.type === 'UserInput').length > 1) supported = false;
  const accept = Array.isArray(row.ResponseOptions)
    ? row.ResponseOptions.map(object).find(response => response?.ResponseType === 'Accepted') : null;
  const acceptLabel = supported && !blocking && typeof accept?.Label === 'string' && accept.Label.trim() ? accept.Label : null;
  return { id: randomUUID(), token: row.DisclaimerToken, title: row.Title, body: row.Body, blocking, conditions, acceptLabel };
}

export function createSaxoDisclaimerReview(send: SaxoSend, now = Date.now) {
  type Pending = { notice: DisclaimerNotice; token: string; context: string; credentials: SaxoCredentials; expiresAt: number };
  const pending = new Map<string, Pending>();
  const seen = new Map<string, number>();
  function prune() {
    const at = now();
    for (const [id, entry] of pending) if (at >= entry.expiresAt) pending.delete(id);
    for (const [key, expires] of seen) if (at >= expires) seen.delete(key);
  }
  return {
    receive(answer: unknown, context: string | null, tokens: readonly string[], credentials: SaxoCredentials) {
      prune();
      if (!context || !SAXO_DISCLAIMER_TOKEN.test(context) || !tokens.length) return;
      const data = object(answer)?.Data;
      if (!Array.isArray(data)) return;
      const notices = data.map(parseNotice);
      if (notices.length !== tokens.length || new Set(tokens).size !== tokens.length ||
          tokens.some(token => notices.filter(notice => notice?.token === token).length !== 1)) return;
      // A blocking item stops the whole order context, so no other item in it may record acceptance.
      const readOnly = notices.some(notice => !notice?.acceptLabel);
      for (const item of notices) {
        if (!item || seen.size >= 100) break;
        const { token, ...notice } = item;
        const key = `${context}\0${token}`;
        if (seen.has(key)) continue;
        const expiresAt = now() + MAX_AGE;
        seen.set(key, expiresAt);
        pending.set(notice.id, { notice: readOnly ? { ...notice, acceptLabel: null } : notice, token, context, credentials, expiresAt });
      }
    },
    list(): DisclaimerNotice[] {
      prune();
      return [...pending.values()].map(({ notice }) => notice);
    },
    dismiss(id: unknown) {
      if (typeof id !== 'string') throw new Error('Choose a Saxo disclaimer review.');
      pending.delete(id);
    },
    async accept(input: unknown) {
      prune();
      const answer = object(input);
      const entry = typeof answer?.id === 'string' ? pending.get(answer.id) : undefined;
      if (!entry || !entry.notice.acceptLabel) throw new Error('This Saxo disclaimer cannot be accepted.');
      const { notice, token, context, credentials } = entry;
      const needsText = notice.conditions.find(condition => condition.type === 'UserInput');
      const needsChecks = notice.conditions.filter(condition => condition.type === 'Checkbox').length;
      if (answer?.readToEnd !== true || answer.confirm !== 'accept' || !Array.isArray(answer.checks) ||
          answer.checks.length !== needsChecks || answer.checks.some(checked => checked !== true) ||
          (needsText ? answer.userInput !== needsText.text : answer.userInput !== undefined)) {
        throw new Error('Read all the Saxo text and complete its required conditions before accepting.');
      }
      // Consume before awaiting transport. A timeout cannot tell us that Saxo did not register it.
      pending.delete(notice.id);
      await send({ method: 'POST', path: SAXO_DISCLAIMER_PATH, credentials,
        beforeWrite() { if (now() >= entry.expiresAt) throw new Error('This Saxo disclaimer expired before dispatch.'); },
        body: { DisclaimerContext: context, DisclaimerToken: token, ResponseType: 'Accepted', ...(needsText ? { UserInput: answer.userInput } : {}) } });
    },
  };
}

export type SaxoDisclaimerReview = ReturnType<typeof createSaxoDisclaimerReview>;
