export interface DockerSaid {
  /** Docker itself said no, so what was asked did not happen. False also means: nobody knows. */
  refused: boolean;
  /** One line for the owner, never the command that failed. */
  why: string;
}

/**
 * What a failed call of the docker CLI says. The daemon's answer can stand anywhere: CLI 28 writes a line of its own after
 * it ("Error: failed to rename container named ..."), CLI 29 puts such words in front of it, and `docker run` ends with a hint.
 */
export function dockerSaid(e: unknown): DockerSaid {
  const { killed, stderr, message } = e as { killed?: unknown; stderr?: unknown; message?: unknown };
  if (killed === true) return { refused: false, why: 'Docker did not answer in time' };
  // execFile's own message repeats the whole command.
  const own = String(message ?? e);
  const text = (String(stderr ?? '').trim() || (own.startsWith('Command failed') ? '' : own)).replace(/\b([0-9a-f]{12})[0-9a-f]{52}\b/g, '$1');
  const daemon = /Error response from daemon: *(.+)/i.exec(text)?.[1]?.trim();
  if (daemon) return { refused: true, why: daemon };
  const last = text.split('\n').map((l) => l.trim()).filter((l) => l && !/--help\b/.test(l)).pop();
  return { refused: false, why: last ?? 'Docker did not say why' };
}
