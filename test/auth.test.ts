import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { hashPassword, verifyPassword } from '../src/server/auth.js';
import { QuietusDB } from '../src/server/db.js';
import { tmpDir } from './helpers/tmp.js';

const freshDb = (t: TestContext) => new QuietusDB(path.join(tmpDir(t, 'quietus-auth-'), 'quietus.db'));

describe('Auth: first-boot admin and sessions', () => {
  it('creates only the first admin; a second create is refused', async (t) => {
    const db = freshDb(t);
    assert.equal(db.hasAdminUser(), false);
    assert.equal(db.createAdminUserIfEmpty('admin', await hashPassword('hunter2-super-secret')), true);
    assert.equal(db.createAdminUserIfEmpty('attacker', await hashPassword('second-attacker-pass')), false);
    assert.equal(db.hasAdminUser(), true);
    assert.equal(db.getUserByUsername('attacker'), undefined);
  });

  it('verifies the right password and refuses a wrong one', async (t) => {
    const db = freshDb(t);
    db.createAdminUserIfEmpty('admin', await hashPassword('hunter2-super-secret'));
    const user = db.getUserByUsername('admin');
    assert.ok(user);
    assert.equal(await verifyPassword('hunter2-super-secret', user.password_hash), true);
    assert.equal(await verifyPassword('wrong-password', user.password_hash), false);
  });

  it('resolves a session until it is deleted', (t) => {
    const db = freshDb(t);
    const token = db.createSession('admin');
    assert.equal(db.getSession(token)?.username, 'admin');
    db.deleteSession(token);
    assert.equal(db.getSession(token), undefined);
  });
});
