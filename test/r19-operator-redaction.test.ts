import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createStackOnDisk } from '../src/server/compose.js';
import { QuietusDB } from '../src/server/db.js';
import { OperationLockManager } from '../src/server/locks.js';
import { createOperatorApiRouter } from '../src/server/operator-api.js';
import { EventHub } from '../src/server/sse.js';
import type { OperatorApiScope } from '../src/shared/types.js';
import { FakeDocker } from './helpers/fake-docker.js';
import { makeContainer } from './helpers/make-stack.js';
import { tmpDir } from './helpers/tmp.js';

// R19: a key below full-access never reads a password out of a stack's files.

const COMPOSE = [
  'services:',
  '  db:',
  '    image: postgres:16',
  '    environment:',
  '      POSTGRES_PASSWORD: hunter2-map',
  '      POSTGRES_DB: appdb',
  '  app:',
  '    image: nginx:alpine',
  '    environment:',
  '      - API_TOKEN=hunter2-seq',
  '      - DATABASE_URL=postgres://app:hunter2-uri@db:5432/appdb',
  '      - TZ=Europe/Berlin',
  '',
].join('\n');
const PROD_ENV = 'DB_PASSWORD=hunter2-env\nTZ=Europe/Berlin\nDATABASE_URL=postgres://app:hunter2-envuri@db:5432/appdb\n';
const SECRETS_YAML = 'db:\n  password: hunter2-yaml\n  host: db.internal\n';
const BARE_SECRET = 'hunter2-bare\n';

/** The operator API over one stack `demo` whose files hold passwords, with a key of the given scope. */
function setup(t: TestContext, scope: OperatorApiScope, allowEnvAccess: boolean) {
  const dir = tmpDir(t, 'quietus-r19-');
  const stacksDir = path.join(dir, 'stacks');
  const composePath = createStackOnDisk(stacksDir, 'demo', COMPOSE, 'DOTENV_SECRET=hunter2-dotenv\n');
  const stackDir = path.dirname(composePath);
  fs.writeFileSync(path.join(stackDir, 'prod.env'), PROD_ENV);
  fs.writeFileSync(path.join(stackDir, 'secrets.yaml'), SECRETS_YAML);
  fs.writeFileSync(path.join(stackDir, 'db_secret.txt'), BARE_SECRET);
  fs.writeFileSync(path.join(stackDir, 'notes.txt'), 'plain notes\n');
  const db = new QuietusDB(path.join(dir, 'quietus.db'));
  db.upsertDiscoveredContainers([
    makeContainer({
      id: 'c3',
      name: 'demo',
      image: 'nginx:alpine',
      currentTag: 'alpine',
      composeFile: composePath,
      labels: { 'app.role': 'web', 'traefik.http.middlewares.a.basicauth.users': 'u:hunter2-label' },
    }),
  ]);
  db.updateStack('demo', {
    customBackupCmd: 'pg_dump --password=hunter2-backup',
    customRestoreCmd: 'psql --password=hunter2-restore',
    httpProbeUrl: 'https://probe:hunter2-probe@demo.internal/health?token=hunter2-query',
    runbook: 'root password is hunter2-runbook',
  });
  const app = createOperatorApiRouter({ db, docker: new FakeDocker(), events: new EventHub(), stacksDir, locks: new OperationLockManager() });
  const { rawKey } = db.createOperatorApiKey({ name: scope, scope, allowEnvAccess });
  db.updateSettings({ operatorApiEnabled: true });
  const auth = { Authorization: `Bearer ${rawKey}` };
  const read = async (file: string) => {
    const res = await app.request(`/stacks/demo/file?path=${encodeURIComponent(file)}`, { headers: auth });
    return { status: res.status, content: ((await res.json()) as { content?: string }).content ?? '' };
  };
  const list = async () => ((await (await app.request('/stacks/demo/files', { headers: auth })).json()) as { files: Array<{ relPath: string }> }).files.map((f) => f.relPath);
  const write = (file: string, content: string) =>
    app.request('/stacks/demo/file', { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ path: file, content }) });
  const text = async (url: string, init: RequestInit = {}) => {
    const res = await app.request(url, { ...init, headers: { ...auth, 'Content-Type': 'application/json' } });
    return { status: res.status, text: await res.text() };
  };
  return { read, list, write, stackDir, text };
}

const LOWER: OperatorApiScope[] = ['read', 'tags-and-tiers', 'lifecycle-ops'];

describe('R19: operator keys below full-access read files with the secrets taken out', () => {
  for (const scope of LOWER) {
    it(`${scope} key reads the compose file with POSTGRES_PASSWORD redacted`, async (t) => {
      const r = await setup(t, scope, false).read('docker-compose.yml');
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.content, /hunter2-map/);
      assert.match(r.content, /POSTGRES_PASSWORD: <REDACTED>/);
    });

    it(`${scope} key with env access reads prod.env with its values redacted`, async (t) => {
      const r = await setup(t, scope, true).read('prod.env');
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.content, /hunter2/);
      assert.match(r.content, /DB_PASSWORD=<REDACTED>/);
    });
  }

  it('read key reads the compose file with a list-style secret redacted', async (t) => {
    const r = await setup(t, 'read', false).read('docker-compose.yml');
    assert.doesNotMatch(r.content, /hunter2-seq/);
  });

  it('read key reads the compose file with the password inside a connection address redacted', async (t) => {
    const r = await setup(t, 'read', false).read('docker-compose.yml');
    assert.doesNotMatch(r.content, /hunter2-uri/);
  });

  it('read key still reads what is not a secret', async (t) => {
    const r = await setup(t, 'read', false).read('docker-compose.yml');
    assert.match(r.content, /POSTGRES_DB: appdb/);
    assert.match(r.content, /TZ=Europe\/Berlin/);
    assert.match(r.content, /image: postgres:16/);
  });

  it('read key reads a plain text file unchanged', async (t) => {
    const r = await setup(t, 'read', false).read('notes.txt');
    assert.equal(r.content, 'plain notes\n');
  });

  it('read key with env access reads .env with its values redacted', async (t) => {
    const r = await setup(t, 'read', true).read('.env');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.content, /hunter2/);
  });

  it('read key with env access reads secrets.yaml with its values redacted', async (t) => {
    const r = await setup(t, 'read', true).read('secrets.yaml');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.content, /hunter2/);
    assert.match(r.content, /host: db.internal/);
  });

  it('read key with env access reads a secret file that is only the value as redacted', async (t) => {
    const r = await setup(t, 'read', true).read('db_secret.txt');
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.content, /hunter2/);
  });
});

describe('R19: a file named like an env or secret file needs the key env access', () => {
  for (const file of ['prod.env', 'secrets.yaml', 'db_secret.txt', '.env', 'PROD.ENV']) {
    it(`read key without env access is refused ${file}`, async (t) => {
      assert.equal((await setup(t, 'read', false).read(file)).status, 403);
    });
  }

  it('full-access key without env access is refused prod.env', async (t) => {
    assert.equal((await setup(t, 'full-access', false).read('prod.env')).status, 403);
  });

  it('a key without env access is not shown env or secret files in the list', async (t) => {
    const files = await setup(t, 'read', false).list();
    assert.deepEqual(files, ['docker-compose.yml', 'notes.txt']);
  });

  it('a key with env access is shown them', async (t) => {
    const files = await setup(t, 'read', true).list();
    for (const f of ['prod.env', 'secrets.yaml', 'db_secret.txt', '.env']) assert.ok(files.includes(f), f);
  });

  it('full-access key without env access cannot write prod.env', async (t) => {
    const s = setup(t, 'full-access', false);
    assert.equal((await s.write('prod.env', 'DB_PASSWORD=changed\n')).status, 403);
    assert.equal(fs.readFileSync(path.join(s.stackDir, 'prod.env'), 'utf8'), PROD_ENV);
  });
});

describe('R19: the stack a key below full-access is shown carries status and no secret', () => {
  for (const scope of LOWER) {
    for (const url of ['/stacks', '/stacks/demo']) {
      it(`${scope} key GET ${url}: no command, probe address, runbook or secret label value`, async (t) => {
        const r = await setup(t, scope, true).text(url);
        assert.equal(r.status, 200);
        assert.doesNotMatch(r.text, /hunter2/);
      });
    }
  }

  it('read key still gets the status fields and the labels that are not secrets', async (t) => {
    const r = await setup(t, 'read', false).text('/stacks/demo');
    const stack = (JSON.parse(r.text) as { stack: { name: string; tier: string; containers: Array<{ state: string; labels: Record<string, string> }> } }).stack;
    assert.equal(stack.name, 'demo');
    assert.equal(typeof stack.tier, 'string');
    assert.equal(typeof stack.containers[0]?.state, 'string');
    assert.equal(stack.containers[0]?.labels['app.role'], 'web');
  });

  it('tags-and-tiers key: the stack its PATCH returns carries no secret either', async (t) => {
    const r = await setup(t, 'tags-and-tiers', false).text('/stacks/demo', { method: 'PATCH', body: JSON.stringify({ tier: 'pinned' }) });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /hunter2/);
  });

  for (const url of ['/stacks', '/stacks/demo']) {
    it(`full-access key GET ${url}: every field as stored`, async (t) => {
      const r = await setup(t, 'full-access', false).text(url);
      for (const secret of ['hunter2-backup', 'hunter2-restore', 'hunter2-probe', 'hunter2-runbook', 'hunter2-label']) assert.ok(r.text.includes(secret), secret);
    });
  }
});

describe('R19: a full-access key reads files as they are', () => {
  it('full-access key reads the compose file unredacted', async (t) => {
    const r = await setup(t, 'full-access', false).read('docker-compose.yml');
    assert.equal(r.content, COMPOSE);
  });

  it('full-access key with env access reads prod.env unredacted', async (t) => {
    const r = await setup(t, 'full-access', true).read('prod.env');
    assert.equal(r.content, PROD_ENV);
  });

  it('full-access key with env access reads the bare secret file unredacted', async (t) => {
    const r = await setup(t, 'full-access', true).read('db_secret.txt');
    assert.equal(r.content, BARE_SECRET);
  });
});

// Review round: a plain name that leads to an env file, and a secret that runs over several lines.

describe('R19 review: a plain-named link to an env file is an env file', () => {
  const linked = (t: TestContext, scope: OperatorApiScope, allowEnvAccess: boolean) => {
    const s = setup(t, scope, allowEnvAccess);
    fs.symlinkSync('.env', path.join(s.stackDir, 'plain.txt'));
    fs.mkdirSync(path.join(s.stackDir, 'secrets'));
    fs.symlinkSync('secrets', path.join(s.stackDir, 'conf'));
    return s;
  };

  for (const scope of [...LOWER, 'full-access'] as OperatorApiScope[]) {
    it(`${scope} key without env access cannot read .env through the link`, async (t) => {
      const r = await linked(t, scope, false).read('plain.txt');
      assert.equal(r.status, 403);
      assert.doesNotMatch(r.content, /hunter2/);
    });
  }

  it('full-access key without env access cannot write .env through the link', async (t) => {
    const s = linked(t, 'full-access', false);
    assert.equal((await s.write('plain.txt', 'DOTENV_SECRET=changed\n')).status, 403);
    assert.equal(fs.readFileSync(path.join(s.stackDir, '.env'), 'utf8'), 'DOTENV_SECRET=hunter2-dotenv\n');
  });

  it('full-access key without env access cannot write a new file into a secrets folder through a linked folder', async (t) => {
    const s = linked(t, 'full-access', false);
    assert.equal((await s.write('conf/new.txt', 'x\n')).status, 403);
    assert.deepEqual(fs.readdirSync(path.join(s.stackDir, 'secrets')), []);
  });

  it('a key with env access still reads through the link', async (t) => {
    const r = await linked(t, 'full-access', true).read('plain.txt');
    assert.equal(r.status, 200);
    assert.equal(r.content, 'DOTENV_SECRET=hunter2-dotenv\n');
  });

  it('a link to a file that is not an env file reads as before', async (t) => {
    const s = setup(t, 'read', false);
    fs.symlinkSync('notes.txt', path.join(s.stackDir, 'also.txt'));
    const r = await s.read('also.txt');
    assert.equal(r.status, 200);
    assert.equal(r.content, 'plain notes\n');
  });
});

describe('R19 review: a secret that runs over several lines loses every line', () => {
  const MULTI: Array<[string, string]> = [
    ['a YAML block under a secret-named key', 'services:\n  app:\n    environment:\n      PRIVATE_KEY: |\n        -----BEGIN hunter2-head-----\n        hunter2-block\n\n        -----END hunter2-tail-----\n      TZ: Europe/Berlin\n'],
    ['a folded YAML block with a chomping mark', 'db:\n  password: >-\n    hunter2-folded\n    more=hunter2-more\n  TZ: Europe/Berlin\n'],
    ['a double-quoted value left open on the key line', 'API_TOKEN="hunter2-first\nhunter2-second\nOTHER=hunter2-third"\nTZ=Europe/Berlin\n'],
    ['a single-quoted YAML value left open on the key line', "db:\n  password: 'hunter2-first\n    hunter2-second'\n  TZ: Europe/Berlin\n"],
    ['a quoted list entry left open', 'environment:\n  - "API_KEY=hunter2-first\n    hunter2-second"\n  - TZ=Europe/Berlin\n'],
  ];
  for (const [what, content] of MULTI) {
    it(`read key: ${what}`, async (t) => {
      const s = setup(t, 'read', false);
      fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), content);
      const r = await s.read('multi.txt');
      assert.equal(r.status, 200);
      assert.doesNotMatch(r.content, /hunter2/);
      assert.match(r.content, /TZ[:=] ?Europe\/Berlin/);
    });
  }

  it('a block under a key that is not secret-named is left alone', async (t) => {
    const s = setup(t, 'read', false);
    const content = 'app:\n  command: |\n    echo one\n    echo two\n';
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), content);
    assert.equal((await s.read('multi.txt')).content, content);
  });

  it('a quoted secret closed on its own line does not swallow the lines after it', async (t) => {
    const s = setup(t, 'read', false);
    fs.writeFileSync(path.join(s.stackDir, 'multi.txt'), 'API_TOKEN="hunter2-one"\nTZ=Europe/Berlin\nNAME="demo"\n');
    const r = await s.read('multi.txt');
    assert.equal(r.content, 'API_TOKEN=<REDACTED>\nTZ=Europe/Berlin\nNAME="demo"\n');
  });
});
