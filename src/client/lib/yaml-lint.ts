import YAML from 'yaml';

export type YamlCheckResult =
  | { ok: true }
  | { ok: false; hint: string; rawMessage: string; line?: number; fixedText?: string };

export function validateYamlLive(text: string, requireServices: boolean): YamlCheckResult {
  if (!text.trim()) {
    return { ok: false, hint: 'YAML file is empty.', rawMessage: 'Empty document' };
  }

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i] ?? '';
    if (/^\t/.test(ln) || /^ +\t/.test(ln)) {
      const fixedLines = [...lines];
      fixedLines[i] = ln.replace(/\t/g, '  ');
      return {
        ok: false,
        line: i + 1,
        hint: `Line ${i + 1} uses a Tab character for indentation. YAML only allows spaces (use 2 spaces).`,
        rawMessage: 'Tab character in indentation',
        fixedText: fixedLines.join('\n'),
      };
    }
  }

  const doc = YAML.parseDocument(text);
  if (doc.errors.length > 0) {
    const err = doc.errors[0];
    const line = err?.linePos?.[0]?.line;
    const rawMessage = (err?.message ?? 'Invalid YAML syntax').split('\n')[0] ?? 'Invalid YAML syntax';
    const { hint, fixedText } = buildFriendlyHint(lines, line, rawMessage);
    return { ok: false, hint, rawMessage, line, fixedText };
  }

  if (requireServices) {
    const js = doc.toJSON() as Record<string, unknown> | null;
    if (!js || typeof js !== 'object' || !js.services || typeof js.services !== 'object') {
      return {
        ok: false,
        hint: 'Missing top-level "services:" block. Every Docker Compose file starts with "services:".',
        rawMessage: 'Missing services key',
      };
    }
  }

  return { ok: true };
}

function buildFriendlyHint(
  lines: string[],
  line: number | undefined,
  rawMessage: string,
): { hint: string; fixedText?: string } {
  const offending = line && line >= 1 ? (lines[line - 1] ?? '') : '';
  const indentMatch = offending.match(/^(\s*)/);
  const indent = indentMatch ? indentMatch[1] : '';
  const trimmed = offending.trim();
  const prevTrimmed = line && line >= 2 ? (lines[line - 2] ?? '').trim() : '';

  // 1. Missing space after colon: KEY:VALUE or KEY:${VAR}
  if (line && /^[A-Za-z0-9_.-]+:[^\s/]/.test(trimmed)) {
    const key = trimmed.split(':')[0] ?? '';
    const val = trimmed.slice(key.length + 1);
    const needsQuotes = val.includes('${') || val.includes(':');
    const replacement = `${indent}${key}: ${needsQuotes ? `"${val}"` : val}`;
    const fixedLines = [...lines];
    fixedLines[line - 1] = replacement;
    return {
      hint: `Line ${line}: Missing a space after ":". Write ${key}: ${needsQuotes ? `"${val}"` : val}`,
      fixedText: fixedLines.join('\n'),
    };
  }

  // 2. KEY=VALUE without leading "- " inside a mapping block
  if (line && /^[A-Za-z0-9_.-]+=/.test(trimmed) && !trimmed.startsWith('- ')) {
    const [k, ...rest] = trimmed.split('=');
    const v = rest.join('=');
    const replacement = `${indent}${k}: "${v}"`;
    const fixedLines = [...lines];
    fixedLines[line - 1] = replacement;
    return {
      hint: `Line ${line}: Found "${k}=..." without a leading "- ". Inside a key-value block, write ${k}: "${v}" (with a colon and space).`,
      fixedText: fixedLines.join('\n'),
    };
  }

  // 3. Mixing "- item" list syntax and "KEY: val" mapping syntax
  if (
    (trimmed.startsWith('- ') && /^[A-Za-z0-9_.-]+:\s/.test(prevTrimmed)) ||
    (/^[A-Za-z0-9_.-]+:\s/.test(trimmed) && prevTrimmed.startsWith('- ')) ||
    /block sequence|nested mappings|implicit key/i.test(rawMessage)
  ) {
    if (trimmed.includes('${') && !trimmed.includes('"') && !trimmed.includes("'")) {
      return {
        hint: `Line ${line}: Wrap \${...} variables in double quotes and put a space after ":" (e.g. KEY: "\${VAR}").`,
      };
    }
    return {
      hint: `Line ${line}: Can't mix "- KEY=VAL" list items and "KEY: val" pairs in the same block (or indentation is off). Pick one style and align spaces.`,
    };
  }

  // 4. Unclosed quote
  const doubleQuotes = (trimmed.match(/"/g) ?? []).length;
  const singleQuotes = (trimmed.match(/'/g) ?? []).length;
  if (doubleQuotes % 2 === 1 || singleQuotes % 2 === 1) {
    return { hint: `Line ${line}: Unclosed quote on this line. Check matching "..." or '...' pairs.` };
  }

  return { hint: line ? `Line ${line}: ${rawMessage}` : rawMessage };
}

/**
 * Non-blocking best-practices warnings for Docker Compose files (missing restart policy,
 * :latest on databases, host port conflicts against running containers, privileged mode).
 */
export function lintComposeBestPractices(text: string, usedHostPorts: number[] = [], ownPorts: number[] = []): string[] {
  const warnings: string[] = [];
  let parsed: { services?: Record<string, Record<string, unknown>> } | null = null;
  try {
    parsed = YAML.parse(text) as { services?: Record<string, Record<string, unknown>> } | null;
  } catch {
    return warnings;
  }
  if (!parsed?.services || typeof parsed.services !== 'object') return warnings;

  const usedSet = new Set(usedHostPorts);
  const ownSet = new Set(ownPorts);

  for (const [svcName, svc] of Object.entries(parsed.services)) {
    if (!svc || typeof svc !== 'object') continue;
    const image = typeof svc.image === 'string' ? svc.image : '';
    if (!svc.restart) {
      warnings.push(`Service "${svcName}" has no restart policy (consider adding restart: unless-stopped).`);
    }
    if (/(postgres|mysql|mariadb|mongo|redis)/i.test(image) && (/:latest$/i.test(image) || !image.includes(':'))) {
      warnings.push(`Service "${svcName}" uses an unpinned or :latest database image (${image}). Pin a major version tag.`);
    }
    if (svc.privileged === true) {
      warnings.push(`Service "${svcName}" sets privileged: true (grants full host access).`);
    }
    if (Array.isArray(svc.ports)) {
      for (const entry of svc.ports) {
        const s = String(entry);
        const parts = s.split(':');
        if (parts.length >= 2) {
          const hostPort = Number(parts[parts.length - 2]?.replace(/[^0-9]/g, ''));
          if (Number.isInteger(hostPort) && hostPort > 0 && usedSet.has(hostPort) && !ownSet.has(hostPort)) {
            warnings.push(`Host port ${hostPort} on "${svcName}" is already bound by another container on this host.`);
          }
        }
      }
    }
  }
  return warnings;
}
