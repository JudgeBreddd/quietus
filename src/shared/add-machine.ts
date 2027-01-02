/** What the command from "Add machine" sets up on the other machine. `stacks` is only its first suggestion. */
export const HELPER = {
  image: 'ghcr.io/judgebreddd/quietus',
  container: 'quietus',
  data: '/srv/quietus/data',
  backups: '/srv/quietus/backups',
  stacks: '/opt/stacks',
} as const;

/** An absolute folder in letters a shell, and Docker's `-v`, take as they are. */
export const plainFolder = (p: string): boolean => /^(\/[\w@+-][\w.@+-]*)+$/.test(p);

/** The one command that starts a helper. It has the one-use key in it, so it is shown once and kept nowhere. */
export function joinCommand(o: { key: string; version: string; stacks: string }): string {
  if (!/^[\w-]+$/.test(o.key) || !/^[\w.+-]+$/.test(o.version) || !plainFolder(o.stacks)) throw new Error('Write the folder as a full path, such as /opt/stacks, without spaces.');
  return [
    `docker run -d --name ${HELPER.container} --restart unless-stopped`,
    '-v /var/run/docker.sock:/var/run/docker.sock',
    `-v ${HELPER.data}:/data`,
    `-v ${HELPER.backups}:/backups`,
    `-v ${o.stacks}:${o.stacks}`,
    `-e QUIETUS_STACKS_DIR=${o.stacks}`,
    `-e QUIETUS_JOIN=${o.key}`,
    `${HELPER.image}:${o.version}`,
  ].join(' \\\n  ');
}

/** Stops and removes a helper by hand. No `-v`: nothing but the container goes. */
export const removeCommand = (container: string = HELPER.container): string => `docker stop ${container} && docker rm ${container}`;

/**
 * Where other machines find this Quietus, guessed from the address of the page. Empty when the page says nothing about it: on
 * the machine itself, or over https, where a reverse proxy stands in between.
 */
export function guessAddress(at: { protocol: string; hostname: string; port: string }): string {
  if (at.protocol !== 'http:' || /^(localhost|127\..*|\[::1\])$/.test(at.hostname)) return '';
  return `${at.hostname}:${at.port || '80'}`;
}
