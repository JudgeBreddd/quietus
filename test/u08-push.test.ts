import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { PushMessage } from '../src/shared/push.js';
import { QuietusDB } from '../src/server/db.js';
import { PushAlerts, pushHost, WAIT_MS } from '../src/server/push.js';
import { protectedRig } from './helpers/protected-rig.js';
import { tmpDir } from './helpers/tmp.js';

/** U08: alerts to a phone. The push company is a stand-in, nothing sleeps, and a test browser opens what it was sent. */
type Body = Parameters<PushAlerts['save']>[1];

class Phone {
  private readonly ecdh = crypto.createECDH('prime256v1');
  private readonly auth = crypto.randomBytes(16);
  readonly endpoint: string;
  readonly sub: Body & { keys: { p256dh: string; auth: string } };
  constructor(name: string) {
    this.endpoint = `https://web.push.apple.com/${name}`;
    this.ecdh.generateKeys();
    this.sub = { endpoint: this.endpoint, keys: { p256dh: this.ecdh.getPublicKey('base64url'), auth: this.auth.toString('base64url') } };
  }
  /** RFC 8291, the way a browser does it: only this phone's own keys open the alert. */
  open(body: Buffer): PushMessage {
    const salt = body.subarray(0, 16);
    const sender = body.subarray(21, 21 + body[20]!);
    const sealed = body.subarray(21 + body[20]!);
    const hkdf = (secret: Buffer, by: Buffer, info: string | Buffer, n: number) => Buffer.from(crypto.hkdfSync('sha256', secret, by, info, n));
    const ikm = hkdf(this.ecdh.computeSecret(sender), this.auth, Buffer.concat([Buffer.from('WebPush: info\0'), this.ecdh.getPublicKey(), sender]), 32);
    const lock = crypto.createDecipheriv('aes-128-gcm', hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12));
    lock.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([lock.update(sealed.subarray(0, -16)), lock.final()]).toString();
    return JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as PushMessage;
  }
}

interface Sent {
  url: string;
  headers: Headers;
  body: Buffer;
}
/** `answers`: what the push company says, attempt by attempt; the last one repeats; 'down' is a network error. `during` runs inside each wait. */
function rig(t: TestContext, answers: Array<number | 'down'> = [201]) {
  const db = new QuietusDB(path.join(tmpDir(t, 'quietus-push-'), 'quietus.db'));
  const sent: Sent[] = [];
  const waits: number[] = [];
  const on = { during: async (_ms: number): Promise<void> => undefined };
  const push = new PushAlerts(db, {
    fetch: async (url, init) => {
      const answer = answers[Math.min(sent.length, answers.length - 1)]!;
      sent.push({ url: String(url), headers: new Headers(init?.headers), body: Buffer.from(await new Response(init?.body).arrayBuffer()) });
      if (answer === 'down') throw new TypeError('fetch failed');
      return new Response(null, { status: answer });
    },
    sleep: async (ms) => {
      waits.push(ms);
      await on.during(ms);
    },
  });
  return { db, push, sent, waits, on };
}
const quiet = (t: TestContext) => t.mock.method(console, 'error', () => undefined).mock;

describe('U08: alerts to a phone (push)', () => {
  it('only the push companies are ever called: any other address is refused', (t) => {
    const { push, db } = rig(t);
    for (const bad of [
      'http://web.push.apple.com/x', 'https://web.push.apple.com:8443/x', 'https://user:pw@web.push.apple.com/x', 'https://web.push.apple.com.example.org/x',
      'https://evilpush.apple.com/x', 'https://169.254.169.254/latest', 'https://localhost/x', 'https://fcm.googleapis.com.evil.example/x', `https://web.push.apple.com/${'x'.repeat(1100)}`, 'nonsense', '', 7,
    ]) assert.equal(pushHost(bad), false, String(bad));
    for (const good of ['https://web.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x']) assert.equal(pushHost(good), true, good);
    const answer = push.save('admin', { ...new Phone('a').sub, endpoint: 'https://10.0.0.5/x' });
    assert.equal('status' in answer && answer.status, 400);
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM push_subscriptions').get()!.n, 0);
  });

  it('keys of the wrong size are refused, and so is a switch from a browser that is not signed up', (t) => {
    const { push } = rig(t);
    const phone = new Phone('a');
    for (const [body, status] of [[{ ...phone.sub, keys: { p256dh: 'AAAA', auth: phone.sub.keys.auth } }, 400], [{ endpoint: phone.endpoint, problems: false }, 409]] as const) {
      const answer = push.save('admin', body);
      assert.equal('status' in answer && answer.status, status);
    }
  });

  it('an alert holds the stack and what it needs, and only the phone it was made for can open it', async (t) => {
    const { push, sent } = rig(t);
    const [a, b] = [new Phone('a'), new Phone('b')];
    push.save('admin', a.sub);
    await push.raise('gave-up', 'media');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, a.endpoint);
    assert.deepEqual(a.open(sent[0]!.body), { title: 'media', body: 'An agent job gave up. This stack needs you', stack: 'media', badge: 0 });
    assert.throws(() => b.open(sent[0]!.body));
    assert.ok(!sent[0]!.body.includes('media'), 'the push company cannot read it');
    const said = JSON.stringify([...sent[0]!.headers]);
    assert.ok(!/media|admin/.test(said), said);
    assert.equal(sent[0]!.headers.get('urgency'), 'high');
    assert.match(sent[0]!.headers.get('topic')!, /^[\w-]{32}$/);
    const jwt = /t=([^,]+)/.exec(sent[0]!.headers.get('authorization')!)![1]!;
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as { sub: string; aud: string };
    assert.deepEqual([claims.sub, claims.aud], ['mailto:push@example.com', 'https://web.push.apple.com']);
  });

  it('problems and approvals come by default, successes only when switched on', async (t) => {
    const { push, sent } = rig(t);
    const phone = new Phone('a');
    push.save('admin', phone.sub);
    await push.raise('updated', 'media');
    assert.equal(sent.length, 0);
    await push.raise('approval', 'media');
    assert.equal(sent.length, 1);
    push.save('admin', { endpoint: phone.endpoint, successes: true, problems: false });
    await push.raise('updated', 'media');
    await push.raise('update-failed', 'media');
    assert.deepEqual(sent.map((s) => phone.open(s.body).body), ['An update waits for your approval', 'Updated and healthy']);
    assert.equal(sent[1]!.headers.get('urgency'), 'normal');
  });

  it('it waits 10 seconds, and is not sent when it was answered or the stack was opened meanwhile', async (t) => {
    const { push, sent, waits, on } = rig(t);
    // Looks are told apart by time, so each case starts a second later.
    const later = () => t.mock.timers.tick(1000);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    push.save('admin', new Phone('a').sub);
    let open = true;
    on.during = async () => void (open = false);
    await push.raise('gave-up', 'media', () => open);
    assert.deepEqual(waits, [WAIT_MS]);
    for (const what of ['media', '*']) {
      on.during = async () => push.look(what);
      await push.raise('gave-up', 'media');
      later();
    }
    assert.equal(sent.length, 0);
    on.during = async () => push.look('another-stack');
    await push.raise('gave-up', 'media');
    assert.equal(sent.length, 1);
  });

  it('switched off during the wait, it is not sent', async (t) => {
    const { push, sent, on } = rig(t);
    const phone = new Phone('a');
    push.save('admin', phone.sub);
    on.during = async () => void push.off('admin', phone.endpoint);
    await push.raise('gave-up', 'media');
    assert.equal(sent.length, 0);
  });

  it('two alerts about one stack inside the wait are one: the newer', async (t) => {
    const { push, sent, on } = rig(t);
    const phone = new Phone('a');
    push.save('admin', phone.sub);
    on.during = async () => {
      on.during = async () => undefined;
      await push.raise('rollback-failed', 'media');
    };
    await push.raise('update-failed', 'media');
    assert.deepEqual(sent.map((s) => phone.open(s.body).body), ['A rollback failed. This stack needs you']);
  });

  it('a busy or unreachable push company is tried again twice; a flat no is not', async (t) => {
    const log = quiet(t);
    const busy = rig(t, [500, 'down', 201]);
    busy.push.save('admin', new Phone('a').sub);
    await busy.push.raise('gave-up', 'media');
    assert.deepEqual([busy.sent.length, busy.waits], [3, [WAIT_MS, 2_000, 10_000]]);
    assert.equal(log.callCount(), 0);
    const no = rig(t, [403]);
    no.push.save('admin', new Phone('secret-address').sub);
    await no.push.raise('gave-up', 'media');
    assert.equal(no.sent.length, 1);
    const said = String(log.calls[0]!.arguments[0]);
    assert.match(said, /web\.push\.apple\.com: HTTP 403/);
    assert.ok(!said.includes('secret-address'), 'the address is never written down');
  });

  for (const gone of [404, 410])
    it(`a phone the push company no longer knows (${gone}) is forgotten`, async (t) => {
      const { push, sent } = rig(t, [gone]);
      const phone = new Phone('a');
      push.save('admin', phone.sub);
      await push.raise('gave-up', 'media');
      assert.equal(push.state('admin', phone.endpoint).on, false);
      await push.raise('gave-up', 'media');
      assert.equal(sent.length, 1);
    });

  it('one login cannot see, change, test or remove the phone of another', async (t) => {
    const { push, sent } = rig(t);
    const phone = new Phone('a');
    push.save('admin', phone.sub);
    assert.equal(push.state('other', phone.endpoint).on, false);
    assert.ok('status' in push.save('other', { endpoint: phone.endpoint, problems: false }));
    assert.ok('status' in (await push.test('other', phone.endpoint)));
    push.off('other', phone.endpoint);
    assert.deepEqual([push.state('admin', phone.endpoint).on, push.state('admin', phone.endpoint).problems, sent.length], [true, true, 0]);
  });

  it('a new address takes the switches of the old one, and the old one goes', (t) => {
    const { push } = rig(t);
    const [old, fresh] = [new Phone('old'), new Phone('new')];
    push.save('admin', { ...old.sub, approvals: false });
    push.save('admin', { ...fresh.sub, replaces: old.endpoint });
    assert.equal(push.state('admin', old.endpoint).on, false);
    const now = push.state('admin', fresh.endpoint);
    assert.deepEqual([now.on, now.problems, now.approvals], [true, true, false]);
  });

  it('one login keeps its 20 newest browsers', (t) => {
    const { push } = rig(t);
    const phones = Array.from({ length: 21 }, (_, i) => new Phone(`p${i}`));
    for (const p of phones) push.save('admin', p.sub);
    assert.deepEqual([phones[0]!, phones[1]!, phones[20]!].map((p) => push.state('admin', p.endpoint).on), [false, true, true]);
  });

  it('six tests a minute, then it says to wait', async (t) => {
    const { push, sent } = rig(t);
    const phone = new Phone('a');
    push.save('admin', phone.sub);
    for (let i = 0; i < 6; i++) assert.deepEqual(await push.test('admin', phone.endpoint), { ok: true });
    const seventh = await push.test('admin', phone.endpoint);
    assert.equal('status' in seventh && seventh.status, 429);
    assert.equal(sent.length, 6);
    assert.match(phone.open(sent[0]!.body).body, /This is a test/);
  });

  it('the key pair is made once, and its private half is in no answer and no export', (t) => {
    const { push, db } = rig(t);
    const { key } = push.state('admin', undefined);
    assert.equal(push.state('admin', undefined).key, key);
    const secret = String(db.sqlite.prepare('SELECT private FROM push_keys').get()!.private);
    assert.ok(secret.length > 40);
    assert.ok(!JSON.stringify([push.state('admin', undefined), db.exportConfig()]).includes(secret));
  });
});

describe('U08: push in the running app', () => {
  it('the routes sign a browser up, switch and remove it; reading and looking leave no work-log row', async (t) => {
    const r = await protectedRig(t);
    const phone = new Phone('a');
    const post = async (what: string, body: unknown) => {
      const res = await r.ui('POST', `/api/push/${what}`, body);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const rows = () => r.db.listWorkLogs(100).length;
    const before = rows();
    assert.equal((await post('state', {})).body.on, false);
    assert.equal((await post('look', { what: 'plain' })).status, 200);
    assert.equal(rows(), before);
    assert.equal((await post('save', phone.sub)).body.on, true);
    assert.equal((await post('save', { endpoint: phone.endpoint, approvals: false })).body.approvals, false);
    assert.equal((await post('state', { endpoint: phone.endpoint })).body.approvals, false);
    assert.equal((await post('off', { endpoint: phone.endpoint })).body.on, false);
    assert.equal(rows(), before + 3);
    assert.ok(!JSON.stringify(r.db.listWorkLogs(100)).includes(phone.endpoint), 'the address is a secret of that browser');
    const refused = await post('save', { ...phone.sub, endpoint: 'https://10.0.0.5/x' });
    assert.equal(refused.status, 400);
    assert.match(String(refused.body.error), /Apple's, Google's and Mozilla's/);
    for (const [what, body] of [['save', { endpoint: phone.endpoint, problems: 'yes' }], ['off', {}], ['look', []], ['state', { endpoint: 5 }]] as const) assert.equal((await post(what, body)).status, 400, what);
  });

  it('an agent job that gave up, and a failed update, raise an alert', async (t) => {
    const r = await protectedRig(t);
    const raised: string[] = [];
    const stub = { raise: async (word: string, stack: string) => void raised.push(`${stack}: ${word}`) };
    r.worker.push = stub;
    r.updater.push = stub;
    const item = r.db.enqueue({ stackName: 'plain', containerName: 'plain-app', kind: 'health-fix', summary: 'look' })!;
    r.db.updateQueueItem(item.id, { status: 'running', payload: { restartResumes: 1 } });
    await r.worker.recoverAfterRestart();
    await r.updater.escalate({ stackName: 'plain', tier: 'auto-all', reason: 'x', uiUrl: '' }, 'update-failed');
    assert.deepEqual(raised, ['plain: gave-up', 'plain: update-failed']);
  });
});
