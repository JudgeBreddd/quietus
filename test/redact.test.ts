import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { redactSecrets } from '../src/server/redact.js';

describe('redactSecrets (R28)', () => {
  it('removes NAME=value for every name ending in TOKEN, KEY, SECRET or PASSWORD', () => {
    const text = [
      '-e QUIETUS_AGENT_TOKEN=2f2ced4319aa',
      'ANTHROPIC_API_KEY=sk-ant-zzz',
      'WEBHOOK_SECRET="two words"',
      "DB_PASSWORD='p a s s'",
      'db_password=lower',
      '{"OPENAI_API_KEY":"sk-json","PATH":"/usr/bin"}',
    ].join('\n');
    const out = redactSecrets(text);
    for (const v of ['2f2ced4319aa', 'sk-ant-zzz', 'two words', 'p a s s', 'lower', 'sk-json']) {
      assert.ok(!out.includes(v), `${v} left in: ${out}`);
    }
    assert.match(out, /QUIETUS_AGENT_TOKEN=\[redacted\]/);
    assert.match(out, /"OPENAI_API_KEY":"\[redacted\]"/);
    assert.match(out, /"PATH":"\/usr\/bin"/, 'other names are kept');
  });

  it('C04 UI review P2-2: a config line with spaces around = and a PASS name (db_pass = hunter2) is masked', () => {
    assert.equal(redactSecrets('db_pass = hunter2'), 'db_pass = [redacted]');
    assert.equal(redactSecrets('DB_PWD=x9 API_TOKEN =t1'), 'DB_PWD=[redacted] API_TOKEN =[redacted]');
  });

  it('keeps names that only contain a secret word, and plain text', () => {
    const text = 'TOKEN_COUNT=5 KEYBOARD=us PATH=/bin the key is fine';
    assert.equal(redactSecrets(text), text);
  });
});
