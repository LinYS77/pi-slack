import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { initialize, open } from '../src/core.mjs';

test('built-in Flash profile accepts key rotation, never an adapter, custom endpoint or different model', async () => {
  assert.equal(process.cwd(), '/source');
  const dir = await mkdtemp('/lab/flash-') + '/state';
  const config = { dir, model: 'deepseek/deepseek-flash', flashKey: 'test-only' };
  await (await initialize(config)).close();
  await (await open({ ...config, flashKey: 'rotated' })).close();
  for (const change of [{ flashKey: '' }, { adapter: '/source/test/probe.ts' }, { agentDir: '/lab' }, { model: 'lab/a' }])
    await assert.rejects(open({ ...config, ...change }), /Flash profile/);
});
