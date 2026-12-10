process.send?.({ type: 'ready' }, () => { if (process.argv[2] === 'crash') process.exit(1); });
process.on('message', (message: unknown) => {
  if (message === 'heartbeat') process.send?.({ type: 'heartbeat' });
  if (message === 'crash' || message === 'shutdown') process.exit(message === 'crash' ? 1 : 0);
  if (message && typeof message === 'object' && 'id' in message) {
    const request = message as { id: number; name: string };
    process.send?.({ id: request.id, ok: true, value: request.name }, () => {
      if (request.name === 'trader.stop') process.exit(0);
    });
  }
});
