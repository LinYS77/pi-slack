// Failure boundaries on the actual bwrap -> Pi CLI pipe and native files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile, readdir, symlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { initialize, open } from '../src/core.mjs';
import { first, lab, png, run, intercept } from './lab.mjs';

// Observe real writes; do not replace the RPC peer. HTTP calls alone cannot prove
// no prompt was sent (an extension can handle it without ever calling the model).
function wire(t) {
  const spawn = ChildProcess.prototype.spawn, sent = [];
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = spawn.call(this, options);
    if (options.file === '/usr/bin/bwrap') {
      const write = this.stdin.write;
      this.stdin.write = function (line, ...args) {
        const ok = write.call(this, line, ...args);
        const { type, message } = JSON.parse(line);
        if (message) sent.push([type, message.split('\n')[0]]);
        return ok;
      };
    }
    return result;
  });
  return (id, command = 'prompt') => sent.filter(([type, mark]) => type === command && mark === `[input:${id}]`).length;
}
const report = (name, facts) => console.log(JSON.stringify({ case: name, ...facts }));
const next = (id, session = 's1') => ({ id, session, text: 'continue' });
const native = (l, r) => join(l.params.dir, 'session-' + r.session, basename(r.file));
// Unexpected success must still release the lock.
const tryOpen = async config => (await open(config)).close();

test('review: a text-only root refusal preserves the exact prior checkpoint, not a damaged Session', async t => {
  const prompts = wire(t);
  const l = await lab(t, { model: 'lab/b' });
  const seed = { ...first, id: 'seed' };
  await assert.rejects(open(l.params), /locked/);
  const r = await run(l.core, seed);
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.equal(l.calls[0].model, 'b');
  await l.restart();
  assert.deepEqual(await run(l.core, seed), r);
  await assert.rejects(l.core.submit({ ...seed, text: 'different' }), /conflict/);
  await assert.rejects(l.core.submit({ ...seed, create: false }), /conflict/);
  const previous = await run(l.core, next('continue'));
  assert.equal(previous.status, 'done');
  assert.equal(prompts('seed'), 1);
  report('control', { seedPrompts: prompts('seed'), lock: 'pass', changedCreate: 'conflict', resume: 'done' });

  const path = native(l, r), prior = await readFile(path);
  const req = { ...next('image'), images: [png] };
  const count = l.calls.length;
  const image = await run(l.core, req);
  const unchanged = prior.equals(await readFile(path)), http = l.calls.length - count;
  const text = await run(l.core, next('text'));
  const other = await run(l.core, { ...first, id: 'other', session: 's2' });
  await l.restart();
  assert.deepEqual(await run(l.core, req), image);
  const again = await run(l.core, next('text2'));
  report('text-only', { image: image.status, reason: image.reason, unchanged, imagePrompts: prompts('image'), http,
    text: text.status, other: other.status, afterRestart: again.status, textPrompts: prompts('text') + prompts('text2') });

  const second = native(l, other);
  await writeFile(second, 'tampered\n', { flag: 'a' });
  const damaged = await run(l.core, { ...next('bad', 's2'), images: [png] });
  const follower = await run(l.core, next('follower', 's2'));
  report('damage + image', { changed: damaged.status, next: follower.status, prompts: prompts('bad') });
  assert.deepEqual([damaged.status, follower.status, prompts('bad')], ['interrupted', 'blocked', 0]);

  assert.equal(image.status, 'rejected');
  assert(!image.answer && !image.anchor && !image.file && unchanged);
  assert.deepEqual([prompts('image'), http, text.status, again.status, other.status], [0, 0, 'done', 'done', 'done']);
  assert.equal(text.anchor.leaf, previous.leaf);
  assert.equal(again.anchor.leaf, text.leaf);
});

test('review: an unknown complete accept is recovered once before same-ID redelivery', async t => {
  const prompts = wire(t), l = await lab(t);
  const uncertain = { ...first, id: 'ambiguous', session: 's3' };
  const journal = l.params.dir + '/journal';
  const stub = await intercept(t, l, 'sync', async () => { throw Error('test sync failure'); });
  const [failure, concurrent] = await Promise.all([1, 2].map(() => l.core.submit(uncertain).catch(e => e)));
  const unknown = await l.core.wait(uncertain.id);
  assert.equal(l.core.status(uncertain.id), unknown);
  await assert.rejects(l.core.submit(uncertain), /unavailable/);
  await assert.rejects(l.core.close(), /test sync failure/);
  l.core = undefined;
  stub.mock.restore();
  const priorCalls = prompts(uncertain.id);
  const raw = await readFile(journal, 'utf8');
  const [op, key, accepted] = JSON.parse(raw.split('\n').at(-2).slice(65));
  const complete = raw.endsWith('\n') && op === 'accept' && key === uncertain.id;
  assert.deepEqual(accepted, { ...uncertain, images: [] });
  await l.restart();
  const recovered = await l.core.wait(uncertain.id);
  const beforeRetry = prompts(uncertain.id);
  const transcript = await readFile(native(l, recovered));
  assert.deepEqual(await run(l.core, uncertain), recovered);
  await assert.rejects(l.core.submit({ ...uncertain, create: false }), /conflict/);
  await assert.rejects(l.core.submit({ ...uncertain, session: 'newTarget' }), /conflict/);
  const same = transcript.equals(await readFile(native(l, recovered)));
  report('complete accept, sync error', { errorCode: failure.code ?? null, prior: unknown.status, priorCalls, complete,
    afterReopen: recovered.status, beforeRetry, callsAfterSameId: prompts(uncertain.id), same });
  assert.deepEqual([unknown.status, priorCalls, complete, recovered.status, beforeRetry, prompts(uncertain.id), same],
    ['unknown', 0, true, 'done', 1, 1, true]);
  for (const e of [failure, concurrent]) {
    assert.equal(e.code, 'ACCEPT_UNKNOWN');
    assert.equal(e.id, uncertain.id);
    assert.match(e.cause.message, /test sync failure/);
  }
});

test('review: recovering missing files or a missing root never creates a new history', async t => {
  const prompts = wire(t), l = await lab(t);
  const { dir } = l.params, journal = dir + '/journal';
  const seed = { ...first, id: 'seed' };
  const r = await run(l.core, seed);
  await l.core.close();
  await rename(journal, journal + '.saved');
  await assert.rejects(open(l.params), /ENOENT|missing|journal/);
  assert(!existsSync(journal));
  await rename(journal + '.saved', journal);
  await l.restart();
  assert.deepEqual(await run(l.core, seed), r);
  report('missing journal control', { refused: true, restoredSeedPrompts: prompts('seed') });
  await l.core.close();
  await rename(dir, dir + '-moved');
  let refused = false;
  try { l.core = await open(l.params); } catch (e) { assert.equal(e.code, 'ENOENT'); refused = true; }
  if (!refused) await run(l.core, seed);
  report('missing state root', { refused, recreated: existsSync(dir), seedPrompts: prompts('seed') });
  assert.deepEqual([refused, existsSync(dir), prompts('seed')], [true, false, 1]);
  await rename(dir + '-moved', dir);
  await l.restart();
  assert.deepEqual(await run(l.core, seed), r);
  assert.equal(prompts('seed'), 1);
});

test('explicit initialization is exclusive; ordinary open never creates or fills missing paths', async t => {
  const l = await lab(t);
  const cfg = { ...l.params, dir: l.base + '/new' };
  await assert.rejects(tryOpen({ ...cfg, create: true, fresh: true }), { code: 'ENOENT' });
  assert(!existsSync(cfg.dir));
  const c = await initialize(cfg);
  await c.close();
  const original = await readFile(cfg.dir + '/journal');
  await assert.rejects(initialize(cfg), { code: 'EEXIST' });
  assert.deepEqual(await readFile(cfg.dir + '/journal'), original);
  await rename(cfg.dir + '/lock', cfg.dir + '/renamed');
  await assert.rejects(open(cfg), { code: 'ENOENT' });
  assert(!existsSync(cfg.dir + '/lock'));
  const empty = { ...cfg, dir: l.base + '/empty' };
  await mkdir(empty.dir, { mode: 0o700 });
  await assert.rejects(open(empty), { code: 'ENOENT' });
  await assert.rejects(initialize(empty), { code: 'EEXIST' });
  await symlink(empty.dir, l.base + '/alias');
  await assert.rejects(initialize({ ...cfg, dir: l.base + '/alias/child' }), /canonical/);
  assert.deepEqual(await readdir(empty.dir), []);
});

test('review: if the unconfirmed accept did not survive, same-ID resubmission is the only execution', async t => {
  const prompts = wire(t), l = await lab(t);
  const path = l.params.dir + '/journal';
  const acknowledged = await readFile(path);
  const stub = await intercept(t, l, 'sync', async () => { throw Error('accept EIO'); });
  await assert.rejects(l.core.submit(first), /accept EIO/);
  await assert.rejects(l.core.close(), /accept EIO/);
  l.core = undefined;
  stub.mock.restore();
  await writeFile(path, acknowledged); // simulate losing only the unsynced suffix, not an operator repair
  await l.restart();
  assert.equal(l.core.status(first.id), undefined);
  assert.equal(prompts(first.id), 0);
  const [a, b] = await Promise.all([run(l.core), run(l.core)]);
  assert.deepEqual(a, b);
  assert.equal(a.status, 'done');
  assert.equal(prompts(first.id), 1);
  report('lost unsynced accept', { afterRestart: 'absent', beforeRetry: 0, afterTwoRetries: prompts(first.id) });
});

test('review: visible start is never treated as mere admission, even with zero model calls', async t => {
  const prompts = wire(t), l = await lab(t);
  let syncs = 0;
  const stub = await intercept(t, l, 'sync', async call => {
    if (++syncs === 2) throw Error('start EIO');
    return call();
  });
  await l.core.submit(first);
  assert.equal((await l.core.wait(first.id)).status, 'unknown');
  await assert.rejects(l.core.close(), /start EIO/);
  l.core = undefined;
  stub.mock.restore();
  await l.restart();
  const r = await run(l.core);
  assert.equal(r.status, 'interrupted');
  assert.equal((await run(l.core, next('child'))).status, 'blocked');
  assert.equal(prompts(first.id) + l.calls.length, 0);
  report('start sync error', { afterRestart: r.status, prompts: prompts(first.id) });
});

test('review: a visible but unsynced seal must not allow recovery while sync still fails', async t => {
  const prompts = wire(t);
  const l = await lab(t);
  const stub = await intercept(t, l, 'sync', async () => { throw Error('seal EIO'); }, 'lock');
  await assert.rejects(l.core.submit(first), /seal EIO/);
  assert.equal((await l.core.wait(first.id)).status, 'unknown');
  await assert.rejects(l.core.close(), /seal EIO/);
  l.core = undefined;
  let refused = false;
  try { await l.restart(); } catch (e) { assert.match(e.message, /seal EIO/); refused = true; }
  finally { stub.mock.restore(); }
  report('unsynced seal', { refusedWhileFaulted: refused, prompts: prompts(first.id) });
  assert(refused);
  assert.equal(prompts(first.id), 0);
  await l.restart();
  const r = await l.core.wait(first.id);
  assert.equal(r.status, 'done');
  assert.deepEqual(await run(l.core), r);
  assert.equal(prompts(first.id), 1);
  report('seal sync restored', { afterRestart: r.status, prompts: prompts(first.id) });
});

test('invalid UTF-8 in a journal cannot hash the same as a literal replacement character', async t => {
  const l = await lab(t);
  const req = { ...first, text: 'literal \uFFFD' };
  assert.equal((await run(l.core, req)).status, 'done');
  await l.restart();
  assert.equal((await run(l.core, req)).status, 'done');
  await l.core.close();
  const path = l.params.dir + '/journal', bytes = await readFile(path);
  const offset = bytes.indexOf('\uFFFD');
  assert(offset > 0);
  const damaged = Buffer.concat([bytes.subarray(0, offset), Buffer.of(255), bytes.subarray(offset + 3)]);
  assert.equal(damaged.toString(), bytes.toString()); // lossy decoding would hide the corruption
  await writeFile(path, damaged);
  await assert.rejects(tryOpen(l.params), /encoded data|integrity/);
  assert.deepEqual(await readFile(path), damaged);
  assert.equal(l.calls.length, 1);
});

test('review: a damaged seal cannot masquerade as its original ASCII digest', async t => {
  const l = await lab(t);
  await l.core.close();
  const lock = l.params.dir + '/lock';
  const seal = await readFile(lock);
  for (const bit of [1, 128]) {
    const corrupt = Buffer.from(seal);
    corrupt[0] ^= bit;
    await writeFile(lock, corrupt);
    await assert.rejects(tryOpen(l.params), /seal/);
    assert.deepEqual(await readFile(lock), corrupt);
  }
});

test('a well-formed seal cannot lag by multiple records under a single serial writer', async t => {
  const l = await lab(t);
  const lock = l.params.dir + '/lock';
  const old = await readFile(lock);
  await run(l.core);
  await l.core.close();
  await writeFile(lock, old);
  await assert.rejects(l.restart(), /seal/);
  assert.deepEqual(await readFile(lock), old);
  assert.equal(l.calls.length, 1);
});

test('review: state moved while writer is live must not recreate directories or dispatch on detached descriptors', async t => {
  const l = await lab(t);
  const prompts = wire(t);
  const { dir } = l.params;
  await rename(dir, dir + '-moved');
  const receipt = await l.core.submit(first).catch(e => e);
  const result = await l.core.wait(first.id);
  report('live root moved', { submit: receipt.status ?? receipt.code, result: result.status,
    recreated: existsSync(dir), prompts: prompts(first.id) });
  assert.deepEqual([result.status, existsSync(dir), prompts(first.id)], ['unknown', false, 0]);
  await assert.rejects(l.core.close(), /ENOENT/);
  l.core = undefined;
  await rename(dir + '-moved', dir);
  await l.restart();
  assert.equal(l.core.status(first.id), undefined);
  assert.equal((await run(l.core)).status, 'done');
  assert.equal(prompts(first.id), 1);
});

test('review: sent but handled is not a local rejection, even with unchanged bytes and no HTTP call', async t => {
  const prompts = wire(t), l = await lab(t, { adapter: '/source/test/probe.ts' });
  const seed = await run(l.core);
  const path = native(l, seed), bytes = await readFile(path);
  const r = await run(l.core, { ...next('handled'), text: 'consume' });
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual([prompts('handled'), l.calls.length, r.status], [1, 1, 'interrupted']);
  await l.restart();
  assert.equal((await run(l.core, next('next'))).status, 'blocked');
  report('handled by extension', { prompts: prompts('handled'), http: l.calls.length - 1, unchanged: true, result: r.status });
});

test('a text-only model refuses both kinds of image injection without poisoning the live root', async t => {
  const sent = wire(t), l = await lab(t, { model: 'lab/b' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  l.plan.push({ hold: () => { entered.resolve(); return release.promise; } });
  await l.core.submit(first);
  await entered.promise;
  try {
    for (const kind of ['steer', 'follow_up']) {
      const input = { job: first.id, id: kind, kind, text: 'more' };
      await assert.rejects(l.core.input({ ...input, images: [png] }), /text-only/);
      assert.equal(sent(kind, kind), 0);
      assert.equal(await l.core.input(input), 'queued');
      assert.equal(sent(kind, kind), 1);
    }
  } finally { release.resolve(); }
  const result = await l.core.wait(first.id);
  assert.equal(result.status, 'done');
  assert.deepEqual(result.inputs, { steer: 'consumed', follow_up: 'consumed' });
});

test('review: if paths are replaced during sync, do not ACK the wrong root', async t => {
  const prompts = wire(t), l = await lab(t);
  const { dir } = l.params, other = dir + '-other';
  await (await initialize({ ...l.params, dir: other })).close();
  const stub = await intercept(t, l, 'sync', async call => {
    await call();
    await rename(dir, dir + '-saved');
    await rename(other, dir);
  });
  const receipt = await l.core.submit(first).catch(e => e);
  const r = await l.core.wait(first.id);
  stub.mock.restore();
  report('root swapped during sync', { submit: receipt.code ?? receipt.status, result: r.status, prompts: prompts(first.id) });
  assert.deepEqual([receipt.code, r.status, prompts(first.id)], ['ACCEPT_UNKNOWN', 'unknown', 0]);
  await assert.rejects(l.core.close(), /replaced/);
  l.core = undefined;
  await rename(dir, other);
  await rename(dir + '-saved', dir);
  await l.restart();
  assert.equal((await run(l.core)).status, 'done');
  assert.equal(prompts(first.id), 1);
});

test('review: unsent is insufficient when shutdown mutates history or Pi dies', async t => {
  const prompts = wire(t);
  const l = await lab(t, { model: 'lab/b', adapter: '/source/test/probe.ts' });
  for (const session of ['dirtyEmpty', 'change-on-close', 'kill-on-close']) {
    const create = session === 'dirtyEmpty';
    const dir = l.params.dir + '/session-' + session;
    if (!create) {
      const seed = await run(l.core, { ...first, session, id: 'seed-' + session });
      assert.equal(seed.status, 'done');
      await writeFile(join(dir, session), '');
    }
    const r = await run(l.core, { ...first, create, session, id: session, images: [png] });
    assert.equal(r.status, 'interrupted', JSON.stringify(r));
    if (session === 'kill-on-close') assert.match(r.reason, /RPC exited/);
    else {
      const file = (await readdir(dir)).find(f => f.endsWith('.jsonl'));
      assert((await readFile(join(dir, file), 'utf8')).endsWith('modified during shutdown\n'));
    }
    await l.restart();
    const nextResult = await run(l.core, next('follow-' + session, session));
    assert.equal(nextResult.status, 'blocked');
    assert.equal(prompts(session) + prompts(nextResult.id), 0);
    report(session, { prompts: prompts(session), result: r.status, afterRestart: nextResult.status });
  }
});

test('review: rejected first input reserves an empty Session across restart', async t => {
  const prompts = wire(t);
  const l = await lab(t, { model: 'lab/b' });
  const req = { ...first, images: [png] };
  const result = await run(l.core, req);
  const files = await readdir(l.params.dir + '/session-s1');
  await l.restart();
  assert.deepEqual(await run(l.core, req), result);
  await assert.rejects(l.core.submit(first), /conflict/);
  await assert.rejects(l.core.submit({ ...first, id: 'new' }), /already exists/);
  const retry = await run(l.core, next('text'));
  report('empty text-only', { image: result.status, files, prompts: prompts(first.id), afterRestart: retry.status,
    textPrompts: prompts('text') });
  assert.deepEqual([result.status, files, prompts(first.id), retry.status, prompts('text')], ['rejected', [], 0, 'done', 1]);
  assert.equal(l.calls[0].messages.filter(x => x.role === 'user').length, 1);
});
