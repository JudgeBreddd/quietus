import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export interface Identity {
  key: string;
  cert: string;
  fingerprint: string;
}

/**
 * The main Quietus's own certificate, made once and kept in its data folder. Node cannot make one; openssl can.
 *
 * It lasts 100 years, and nothing happens at its end: a helper compares the certificate's fingerprint with the one in
 * its key and never looks at the date (test/link.test.ts joins with one that has ended).
 */
export async function identity(dataDir: string): Promise<Identity> {
  const dir = path.join(dataDir, 'link');
  const home = path.join(dir, 'identity');
  if (!fs.existsSync(home)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fresh = fs.mkdtempSync(path.join(dir, 'new-'));
    try {
      await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '36500', '-subj', '/CN=quietus', '-keyout', path.join(fresh, 'key.pem'), '-out', path.join(fresh, 'cert.pem')]);
      fs.chmodSync(path.join(fresh, 'key.pem'), 0o600);
      // One rename, so a stop in the middle never leaves a key without its certificate.
      if (!fs.existsSync(home)) fs.renameSync(fresh, home);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  }
  const cert = fs.readFileSync(path.join(home, 'cert.pem'), 'utf8');
  return { key: fs.readFileSync(path.join(home, 'key.pem'), 'utf8'), cert, fingerprint: new crypto.X509Certificate(cert).fingerprint256 };
}
