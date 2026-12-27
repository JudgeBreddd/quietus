import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

// T08: the server builds and the client reads one set of response types (src/shared/api.ts), so renaming a field in
// either place fails `tsc --noEmit`. This guards the wiring: a body written inline again would stop being checked.
const server = fs.readFileSync('src/server/app.ts', 'utf8');
const client = fs.readFileSync('src/client/lib/api.ts', 'utf8');
const shared = fs.readFileSync('src/shared/api.ts', 'utf8');
const types = ['MeResponse', 'OverviewResponse', 'StacksResponse', 'StackResponse', 'QueueResponse', 'SettingsResponse', 'StackFilesResponse'];

describe('shared API response types (T08)', () => {
  for (const t of types) {
    it(`${t} is declared once and used by the server and the client`, () => {
      assert.equal([...shared.matchAll(new RegExp(`export interface ${t}\\b`, 'g'))].length, 1);
      assert.match(server, new RegExp(`(?:body|reply): ${t}\\b`), `app.ts builds its ${t} body with the type`);
      assert.match(client, new RegExp(`\\b${t}\\b`), `lib/api.ts reads ${t}`);
      assert.ok(!new RegExp(`interface ${t}\\b`).test(client + server), `${t} is not redeclared`);
    });
  }
});
