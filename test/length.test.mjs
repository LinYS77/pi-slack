import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, readFile, stat, truncate } from 'node:fs/promises';
import { first, lab, png, run, intercept } from './lab.mjs';
import { open } from '../src/core.mjs';

test('truncation or growth during sync prevents ACK, latches fault and never runs the request', async t => {
  for (const mode of ['cut', 'grow']) {
    const l = await lab(t), path = l.params.dir + '/journal';
    const stub = await intercept(t, l, 'sync', async call => {
      await call();
      if (mode === 'cut') await truncate(path, (await stat(path)).size - 1);
      else await appendFile(path, 'external');
    });
    await assert.rejects(l.core.submit(first), { code: 'ACCEPT_UNKNOWN' });
    stub.mock.restore();
    const bytes = await readFile(path);
    await assert.rejects(l.core.submit(first), /unavailable/);
    await assert.rejects(l.core.close(), /length/);
    l.core = undefined;
    await assert.rejects(open(l.params), /torn/);
    assert.deepEqual(await readFile(path), bytes);
    assert.equal(l.calls.length, 0);
  }
});

test('same inode, lost complete record: no admission or Pi execution, including after multibyte replay', async t => {
  const l = await lab(t);
  const req = { ...first, text: '验证🧪'.repeat(9000), images: [png] };
  assert.equal((await run(l.core, req)).status, 'done');
  await l.restart();
  const path = l.params.dir + '/journal', bytes = await readFile(path);
  const cut = bytes.lastIndexOf(10, bytes.length - 2) + 1;
  const before = await stat(path);
  await truncate(path, cut);
  assert.equal((await stat(path)).ino, before.ino);
  const receipt = await l.core.submit({ ...first, id: 'after', session: 'other' }).catch(e => e);
  const result = await l.core.wait('after');
  const unchanged = bytes.subarray(0, cut).equals(await readFile(path));
  console.log(JSON.stringify({ case: 'live truncation', before: bytes.length, cut, unchanged,
    receipt: receipt.code ?? receipt.status, result: result.status, extraHTTP: l.calls.length - 1 }));
  const closed = await l.core.close().catch(e => e);
  l.core = undefined;
  assert.deepEqual([unchanged, receipt.code, result.status, l.calls.length], [true, 'ACCEPT_UNKNOWN', 'unknown', 1]);
  assert.match(closed.message, /length/);
  await assert.rejects(open(l.params), /truncated/);
});
