// Node runs after hooks in registration order and stops at the first error. On Windows, deleting
// an open SQLite file can therefore skip a server's close and keep the whole test runner alive.
export function cleanupStack(t: { after(fn: () => Promise<void>): void }) {
  const steps: (() => unknown)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of steps.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  });
  return (close: () => unknown) => { steps.push(close); };
}
