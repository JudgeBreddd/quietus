/**
 * Which images scripts/e2e-live.ts builds and runs. Kept pure so a unit test can hold it.
 * The live test may rebuild its images with `docker build -t <image>`, so only its own tags are
 * allowed: quietus:e2e* and quietus-agent:e2e*, written exactly like that (no registry prefix, no
 * digest). An allowlist, because Docker reads many spellings (docker.io/library/…, index.docker.io/…,
 * no tag) as the tag a real deployment runs.
 */
export const E2E_IMAGES = {
  server: { flag: '--image=', env: 'QUIETUS_E2E_IMAGE', fallback: 'quietus:e2e' },
  agent: { flag: '--agent-image=', env: 'QUIETUS_E2E_AGENT_IMAGE', fallback: 'quietus-agent:e2e' },
} as const;
const ALLOWED = { server: /^quietus:e2e[a-z0-9._-]*$/, agent: /^quietus-agent:e2e[a-z0-9._-]*$/ } as const;

export type E2eImageChoice = { ok: true; image: string } | { ok: false; error: string };

/** The flag wins over the env, which wins over the fallback. */
export function pickE2eImage(
  kind: keyof typeof E2E_IMAGES,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): E2eImageChoice {
  const spec = E2E_IMAGES[kind];
  const flag = argv.find((a) => a.startsWith(spec.flag))?.slice(spec.flag.length);
  const image = (flag || env[spec.env] || spec.fallback).trim();
  if (!ALLOWED[kind].test(image)) {
    return {
      ok: false,
      error: `refusing ${kind} image "${image}": the live test may rebuild it, so only ${spec.fallback} or ${spec.fallback}-<name> is allowed.`,
    };
  }
  return { ok: true, image };
}
