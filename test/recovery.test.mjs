import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { open as file, readFile, writeFile } from 'node:fs/promises';
import { open } from '../src/core.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { lab, first, run, intercept } from './lab.mjs';

async function crash(l, stage) {
  await l.core.close();
  const worker = spawn(process.execPath, ['test/crash.mjs', stage, JSON.stringify(l.params)], {
    stdio: ['ignore','ignore','inherit'], timeout: 15000,
  });
  assert.deepEqual(await once(worker, 'close'), [null, 'SIGKILL']);
  for (let n = 0; ; n++) {
    try { return await l.restart(); }
    catch (e) { if (e.message !== 'state locked' || n >= 100) throw e; await delay(20); }
  }
}

test('a stalled journal sync delays ACK and completion, not status or cancellation of Pi', async t => {
  const l = await lab(t);
  const entered = Promise.withResolvers();
  l.plan.push({ hold: () => { entered.resolve(); return new Promise(() => {}); } });
  await l.core.submit(first);
  await entered.promise;
  const fifo = l.base + '/wait';
  execFileSync('/usr/bin/mkfifo', [fifo]);
  const waiting = Promise.withResolvers();
  let firstSync = true, ack = false;
  await intercept(t, l, 'sync', async call => {
    if (firstSync) {
      firstSync = false;
      waiting.resolve();
      await (await file(fifo, 'r')).close(); // actually block a libuv worker, not the main loop
    }
    await call();
  });
  const second = l.core.submit({ ...first, id: 'pending', create: false }).then(() => { ack = true; });
  await waiting.promise;
  try {
    assert.equal(l.core.status('pending').status, 'accepting');
    assert.equal(l.core.cancel('r1').status, 'stopping');
    for (let n = 0; n < 300; n++) {
      if (l.events.some(x => x.event.type === 'agent_settled' && x.event.aborted)) break;
      await delay(10);
    }
    assert(l.events.some(x => x.event.type === 'agent_settled' && x.event.aborted));
    assert.equal(ack, false);
    assert(!l.core.status('r1').answer);
  } finally { await (await file(fifo, 'w')).close(); }
  await second;
  assert.equal((await l.core.wait('r1')).status, 'cancelled');
  assert.equal((await l.core.wait('pending')).status, 'done');
});

test('over 4096 decisions + immediate cancel during admission: oldest request survives replay', { timeout: 300000 }, async t => {
  const l = await lab(t);
  const result = await run(l.core);
  for (let i = 0; i < 4100; i++) {
    const id = `skip-${i}`;
    const submitted = l.core.submit({ ...first, id, create: false });
    l.core.cancel(id);
    await submitted;
    assert.equal((await l.core.wait(id)).status, 'cancelled');
  }
  await l.restart();
  assert.deepEqual(await run(l.core), result);
  assert.equal(l.core.status('skip-0').status, 'cancelled');
  assert.equal(l.calls.length, 1);
});

test('short writes fail closed; never auto-repair torn, changed or whole-record-truncated logs', async t => {
  const l = await lab(t);
  const path = l.params.dir + '/journal';
  const clean = await readFile(path);
  const stub = await intercept(t, l, 'write', async (call, bytes) => {
    await writeFile(path, bytes.subarray(0, 30), { flag: 'a' });
    return { bytesWritten: 30 };
  });
  await assert.rejects(l.core.submit(first), /short journal write/);
  await assert.rejects(l.core.close(), /short journal write/);
  l.core = undefined;
  stub.mock.restore();
  await assert.rejects(open(l.params), /torn/);
  assert.equal(l.calls.length, 0);
  await writeFile(path, clean);
  await l.restart();
  await run(l.core);
  await l.core.close();
  const log = await readFile(path, 'utf8');
  for (const damaged of [log.replace('hello','hullo'), log.slice(0, -1), clean.toString()]) {
    await writeFile(path, damaged);
    await assert.rejects(open(l.params), /integrity|torn|truncated/);
    assert.equal(await readFile(path, 'utf8'), damaged);
  }
});

test('sync failure after write: never report success or start another root until verified replay', async t => {
  const l = await lab(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  l.plan.push({ hold: () => { entered.resolve(); return release.promise; } });
  await l.core.submit(first);
  await entered.promise;
  const stub = await intercept(t, l, 'sync', async () => { throw Error('simulated EIO'); });
  release.resolve();
  const result = await l.core.wait('r1');
  assert.equal(result.status, 'unknown');
  assert(!result.answer);
  await assert.rejects(l.core.submit({ ...first, id: 'more', create: false }), /unavailable/);
  await assert.rejects(l.core.close(), /simulated EIO/);
  l.core = undefined;
  stub.mock.restore();
  await l.restart(); // the complete record can now be read and fsynced
  assert.equal((await run(l.core)).status, 'done');
  assert.equal(l.calls.length, 1);
});

test('restart cannot silently expand an accepted job’s model or tool configuration', async t => {
  const l = await lab(t);
  await l.core.close();
  await assert.rejects(open({ ...l.params, model: 'lab/b' }), /mismatch/);
  await assert.rejects(open({ ...l.params, adapter: '/source/test/probe.ts' }), /mismatch/);
  l.config('settings', { defaultProvider: 'lab', defaultModel: 'b' });
  await assert.rejects(open(l.params), /mismatch/);
  assert.equal(l.calls.length, 0);
});

test('close during a run persists cancellation, releases waiters and defers queued work to restart', async t => {
  const l = await lab(t);
  const entered = Promise.withResolvers();
  l.plan.push({ hold: () => { entered.resolve(); return new Promise(() => {}); } });
  await l.core.submit(first);
  await entered.promise;
  await l.core.submit({ ...first, id: 'later', session: 'second' });
  const w = l.core.wait('later');
  await Promise.all([l.core.close(), l.core.close()]);
  assert.equal((await l.core.wait('r1')).status, 'cancelled');
  assert((await readFile(l.params.dir + '/journal', 'utf8')).includes('["cancel","r1"]'));
  assert.equal((await w).status, 'queued');
  assert.throws(() => l.core.cancel('later'), /unavailable/);
  assert.equal(l.calls.length, 1);
  await l.restart();
  assert.equal((await l.core.wait('later')).status, 'done');
  assert.equal(l.calls.length, 2);
});

test('restart fences uncertain Session and descendants, retains unrelated FIFO work', async t => {
  const l = await lab(t, { adapter: '/source/test/probe.ts' });
  await crash(l, 'orphan');
  assert.equal(l.core.status(first.id).status, 'interrupted');
  assert.equal((await l.core.wait('same')).status, 'blocked');
  assert.equal((await l.core.wait('other')).status, 'done');
  assert.equal(l.calls.length, 2);
  await delay(1200);
  assert(!existsSync(l.params.dir + '/session-s1/late'));
  await l.restart();
  assert.equal((await run(l.core, { ...first, create: false, id: 'again' })).status, 'blocked');
  assert.equal(l.calls.length, 2);
});

test('controller SIGKILL after a side effect, after settlement, and after durable completion', async t => {
  for (const stage of ['tool_execution_end','agent_settled','committed']) {
    const l = await lab(t, { adapter: '/source/test/probe.ts' });
    l.plan.push({ tools: [['stamp', {}]] }, { text: 'final' });
    await crash(l, stage);
    assert(existsSync(l.params.dir + '/session-s1/stamp'));
    const n = l.calls.length;
    for (let i = 0; i < 2; i++) {
      const result = await run(l.core);
      assert.equal(result.status, stage === 'committed' ? 'done' : 'interrupted');
      assert.equal(result.answer, stage === 'committed' ? 'final' : undefined);
      assert.equal(l.calls.length, n);
      await l.restart();
    }
  }
});
