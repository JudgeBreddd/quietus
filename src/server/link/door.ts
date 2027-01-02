import type net from 'node:net';

/** Connections that have not shown who they are: each has a time limit, and past the most allowed the oldest goes. */
export class Strangers {
  private readonly held = new Map<string, { sock: net.Socket; timer: NodeJS.Timeout }>();
  constructor(
    private readonly most: number,
    private readonly ms: number,
  ) {}

  get size(): number {
    return this.held.size;
  }

  // A TLS socket and the one under it are two objects with one address, so the address is the name.
  private static name(s: net.Socket): string {
    return `${s.remoteAddress} ${s.remotePort}`;
  }

  hold(sock: net.Socket): void {
    const name = Strangers.name(sock);
    const drop = (n: string): void => {
      const s = this.held.get(n)?.sock;
      this.forget(n);
      s?.destroy();
    };
    for (const old of this.held.keys()) {
      if (this.held.size < this.most) break;
      drop(old);
    }
    this.held.set(name, { sock, timer: setTimeout(() => drop(name), this.ms) });
    // By the name kept here: a closed socket has no address any more.
    sock.once('close', () => this.held.get(name)?.sock === sock && this.forget(name));
  }

  release(sock: net.Socket): void {
    this.forget(Strangers.name(sock));
  }

  private forget(name: string): void {
    clearTimeout(this.held.get(name)?.timer);
    this.held.delete(name);
  }
}

export interface DoorLimits {
  /** Said nothing yet: a browser opens such connections ahead of need, and Node's own server gives them a minute. */
  silent: [most: number, ms: number];
  /** Started as a helper and is not let in yet. */
  joining: [most: number, ms: number];
}
export const DOOR_LIMITS: DoorLimits = { silent: [256, 60_000], joining: [32, 10_000] };

/**
 * One port for the screen and the link: a TLS connection starts with byte 0x16, a browser's request with a letter.
 * While `link` gives null (no machine was ever added) every connection goes to the screen untouched.
 * The screen's http server listens itself and only its own `connection` listener is moved behind the door: Node starts
 * the check behind its time limits for a request (`headersTimeout`, `requestTimeout`) when that server listens.
 */
export function door(screen: net.Server, link: () => ((sock: net.Socket) => void) | null, limits: DoorLimits = DOOR_LIMITS): { joining: Strangers; silent: Strangers } {
  const silent = new Strangers(...limits.silent);
  const joining = new Strangers(...limits.joining);
  const own = screen.listeners('connection');
  const toScreen = (sock: net.Socket): void => own.forEach((f) => void f.call(screen, sock));
  screen.removeAllListeners('connection');
  screen.on('connection', (sock: net.Socket) => {
    if (!link()) return toScreen(sock);
    silent.hold(sock);
    sock.on('error', () => undefined);
    // It left without a word: with half-open sockets nobody else would close this one.
    const left = (): void => void sock.destroy();
    sock.once('end', left);
    sock.once('data', (first: Buffer) => {
      silent.release(sock);
      sock.off('end', left);
      sock.pause();
      sock.unshift(first);
      const take = first[0] === 0x16 ? link() : null;
      if (take) {
        sock.allowHalfOpen = false;
        joining.hold(sock);
        take(sock);
      } else toScreen(sock);
      process.nextTick(() => sock.resume());
    });
  });
  return { joining, silent };
}
