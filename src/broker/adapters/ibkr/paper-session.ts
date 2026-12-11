import { NotSentError } from '../../errors.ts';

// IBKR paper account ids start with DU; live ids start with U. Documentation names only this prefix, so
// the check refuses everything else rather than trying to recognize live accounts.
const PAPER_ACCOUNT = /^DU[0-9]{4,10}$/;

export const isPaperAccountId = (value: unknown): value is string => typeof value === 'string' && PAPER_ACCOUNT.test(value);

// One connection's proof of which account it trades. Gateway answers its managed accounts on every
// connect and reconnect; a disconnect revokes the proof, so a trading-capable call after a reconnect
// waits for the new answer instead of reusing the old one.
export function createPaperSession(expectedAccount: string) {
  if (!isPaperAccountId(expectedAccount)) throw new Error('Expected account is not a paper account id');
  let confirmed = false;
  return Object.freeze({
    account: expectedAccount,
    onManagedAccounts(accountsList: string): void {
      const accounts = String(accountsList).split(',').map(value => value.trim()).filter(Boolean);
      confirmed = accounts.length === 1 && accounts[0] === expectedAccount;
    },
    onDisconnect(): void { confirmed = false; },
    isConfirmed: () => confirmed,
    assertConfirmed(): void {
      if (!confirmed) throw new NotSentError('IBKR paper account identity is not confirmed on this connection');
    },
  });
}

export type PaperSession = ReturnType<typeof createPaperSession>;
