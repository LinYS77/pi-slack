// This entire process, not just the RPC child, dies at a selected boundary.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { open } from '../src/core.mjs';
import { first } from './lab.mjs';
assert.equal(process.cwd(), '/source');
const [stage, json] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
const core = await open({ ...JSON.parse(json), onEvent(_, e) { if (e.type === stage) die(); } });
await core.submit(stage === 'orphan' ? { ...first, text: stage } : first);
if (stage === 'orphan') {
  await core.submit({ ...first, id: 'same', create: false });
  await core.submit({ ...first, id: 'other', session: 's2' });
  while (!existsSync(JSON.parse(json).dir + '/session-s1/began')) await delay(5);
  die();
}
const result = await core.wait('r1');
assert.equal(result.status, 'done');
if (stage === 'committed') die();
throw Error('crash trigger was not reached');
