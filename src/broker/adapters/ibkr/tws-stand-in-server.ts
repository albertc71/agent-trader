// A TCP server on the loopback interface that answers the way IB Gateway's API port documents: the client's
// "API\0" greeting with a version range, then the server version and connection time, the client's startApi
// message, and the server's nextValidId and managedAccounts messages (interactivebrokers.github.io/tws-api,
// "Connectivity" and "Message codes"). Every message after the greeting is a 4-byte big-endian length and
// NUL-separated fields. It speaks to the real SDK client, so the client's own decoder reads these frames.
// What it cannot show is how a real Gateway times, orders or rejects them, or what its login screen does.
import net from 'node:net';

export interface TwsStandInOptions {
  account: string;
  serverVersion?: number;
  nextValidId?: number;
  // Accept the TCP connection and say nothing, as Gateway does while it waits on a login or a prompt.
  silent?: boolean;
}

const frame = (...fields: (string | number)[]): Buffer => {
  const body = Buffer.from(fields.map(String).join('\0') + '\0', 'utf8');
  const head = Buffer.alloc(4);
  head.writeInt32BE(body.length);
  return Buffer.concat([head, body]);
};

export function createTwsStandInServer(options: TwsStandInOptions) {
  const serverVersion = options.serverVersion ?? 176;
  let silent = options.silent ?? false;
  let account = options.account;
  const muted = new Set<string>();
  const sockets = new Set<net.Socket>();
  // The messages clients sent after the greeting, as their NUL-split fields.
  const received: string[][] = [];
  let server: net.Server | null = null;

  const send = (socket: net.Socket, ...fields: (string | number)[]) => { if (!socket.destroyed) socket.write(frame(...fields)); };
  const announce = (socket: net.Socket) => {
    send(socket, '9', '1', options.nextValidId ?? 100);
    send(socket, '15', '1', account);
  };

  function onConnection(socket: net.Socket) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let greeted = false;
    socket.on('data', data => {
      buffer = Buffer.concat([buffer, data]);
      if (!greeted) {
        // "API\0" then a 4-byte length and the version range, which the client sends once and unframed.
        if (buffer.length < 9) return;
        const size = buffer.readInt32BE(4);
        if (buffer.length < 8 + size) return;
        buffer = buffer.subarray(8 + size);
        greeted = true;
        if (silent) return;
        send(socket, serverVersion, '20260105 09:30:00 GMT');
      }
      while (buffer.length >= 4) {
        const size = buffer.readInt32BE(0);
        if (buffer.length < 4 + size) return;
        const fields = buffer.subarray(4, 4 + size).toString('utf8').split('\0').slice(0, -1);
        buffer = buffer.subarray(4 + size);
        received.push(fields);
        if (silent) continue;
        // startApi (71) is answered with the next order id and the managed accounts; reqManagedAccts (17)
        // with the accounts again. The reads an engine tick makes are answered as an empty account holding
        // 10,000 USD: reqAllOpenOrders (16) -> openOrderEnd (53); reqExecutions (7) -> execDetailsEnd (55);
        // reqCompletedOrders (99) -> completedOrdersEnd (102); reqPositions (61) -> positionEnd (62);
        // reqAccountSummary (62) -> accountSummary (63) rows and accountSummaryEnd (64); reqAccountUpdates (6)
        // -> accountDownloadEnd (54). A muted request id is read and left unanswered, as a stalled Gateway does.
        if (muted.has(fields[0])) continue;
        if (fields[0] === '71') announce(socket);
        else if (fields[0] === '17') send(socket, '15', '1', account);
        else if (fields[0] === '16') send(socket, '53', '1');
        else if (fields[0] === '7') send(socket, '55', '1', fields[2]);
        else if (fields[0] === '99') send(socket, '102');
        else if (fields[0] === '61') send(socket, '62', '1');
        else if (fields[0] === '62') {
          for (const tag of ['TotalCashValue', 'NetLiquidation']) send(socket, '63', '1', fields[2], account, tag, '10000.00', 'USD');
          send(socket, '64', '1', fields[2]);
        } else if (fields[0] === '6' && fields[2] === '1') send(socket, '54', '1', account);
      }
    });
  }

  return {
    received,
    // Port 0 asks the system for a free port, so checks running side by side never collide.
    async listen(port = 0): Promise<number> {
      server = net.createServer(onConnection);
      await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(port, '127.0.0.1', () => resolve()); });
      return (server.address() as net.AddressInfo).port;
    },
    // Gateway going away, as in its daily restart: the listener closes and every client is cut off.
    async stop(): Promise<void> {
      const closing = server;
      server = null;
      for (const socket of [...sockets]) socket.destroy();
      if (closing) await new Promise<void>(resolve => closing.close(() => resolve()));
    },
    dropClients(): void { for (const socket of [...sockets]) socket.destroy(); },
    setSilent(value: boolean): void { silent = value; },
    // Request message ids that are read and never answered; an empty list answers everything again.
    mute(ids: readonly string[]): void { muted.clear(); for (const id of ids) muted.add(id); },
    setAccount(next: string): void { account = next; },
    clients: () => sockets.size,
    // An API error message: code and text as Gateway words them, for the request id (-1 when none).
    sendError(code: number, text: string, requestId = -1): void { for (const socket of sockets) send(socket, '4', '2', requestId, code, text, ''); },
    sendManagedAccounts(list: string): void { for (const socket of sockets) send(socket, '15', '1', list); },
  };
}

export type TwsStandInServer = ReturnType<typeof createTwsStandInServer>;
