import test from 'node:test';
import assert from 'node:assert/strict';
import { lab, first, run, png } from './lab.mjs';
import { open } from '../src/core.mjs';
import { pkg } from '../src/rpc.mjs';
import { basename, join } from 'node:path';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const sessionPath = (l, r) => join(l.params.dir, 'session-' + r.session, basename(r.file));

test('lost, modified or torn native file: refuse before opening or prompting Pi', async t => {
  const l = await lab(t);
  for (const key of ['missing', 'edited', 'torn']) {
    const result = await run(l.core, { ...first, id: key, session: key });
    const file = sessionPath(l, result);
    const bytes = await readFile(file, 'utf8');
    const changed = key === 'edited' ? bytes.replace('hello', 'other') : bytes + '{"id":"unfinished';
    if (key === 'missing') await unlink(file); else await writeFile(file, changed);
    const n = l.calls.length;
    const next = await run(l.core, { id: 'resume-' + key, session: key, text: 'no' });
    assert.equal(next.status, 'interrupted');
    assert.equal(l.calls.length, n);
    if (key !== 'missing') assert.equal(await readFile(file, 'utf8'), changed);
  }
});

test('a real native side branch during generation invalidates the checkpoint even when RPC stayed linear', async t => {
  const l = await lab(t);
  const { SessionManager } = await import(pkg + '/dist/core/session-manager.js');
  const prior = await run(l.core);
  const gate = hold(l.plan);
  await l.core.submit({ ...first, id: 'r2', create: false });
  await gate.entered;
  try {
    const file = sessionPath(l, prior);
    const manager = SessionManager.open(file, join(l.params.dir, 'session-s1'));
    assert.notEqual(manager.getLeafId(), prior.leaf);
    manager.branch(prior.leaf);
    manager.appendCustomEntry('sibling', { unexpected: true });
    assert((await readFile(file, 'utf8')).includes('sibling'));
  } finally { gate.release(); }
  const divergent = await l.core.wait('r2');
  assert.equal(divergent.status, 'interrupted', JSON.stringify(divergent));
  assert(!divergent.answer);
  assert.equal((await run(l.core, { ...first, id: 'r3', create: false })).status, 'blocked');
});

test('one writer, durable deduplication, FIFO even across sessions and restart', async t => {
  const l = await lab(t);
  const blocked = Promise.withResolvers(), entered = Promise.withResolvers();
  l.plan.push({ hold: () => { entered.resolve(); return blocked.promise; } });
  await assert.rejects(open(l.params), /locked/);
  const b = { ...first, id: 'b', session: 'two' };
  await Promise.all([l.core.submit(first), l.core.submit(first), l.core.submit(b)]);
  await entered.promise;
  assert.equal(l.core.status('b').status, 'queued');
  assert.equal(l.calls.length, 1);
  await assert.rejects(l.core.submit({ ...first, text: 'different' }), /conflict/);
  blocked.resolve();
  const original = await l.core.wait(first.id);
  assert.equal((await l.core.wait('b')).status, 'done');
  await l.restart();
  assert.deepEqual(await run(l.core, first), original);
  assert.equal(l.calls.length, 2);
  assert.equal((await run(l.core, { ...first, id: 'c', create: false })).status, 'done');
  assert.equal(l.calls[2].messages.filter(x => x.role === 'user').length, 2);
});

const adapter = '/source/test/probe.ts';

function hold(plan) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  plan.push({ hold: () => { entered.resolve(); return release.promise; } });
  return { entered: entered.promise, release: release.resolve };
}

test('cancellation escalates without confirming success if a boundary handler hangs', async t => {
  const { core, params } = await lab(t, { adapter, cancelGraceMs: 250 });
  await core.submit({ ...first, text: 'orphan' });
  const dir = params.dir + '/session-s1';
  await until(() => existsSync(dir + '/began'));
  core.cancel('r1');
  const r = await core.wait('r1');
  assert.equal(r.status, 'interrupted', JSON.stringify(r));
  assert(!r.answer);
  await delay(1200);
  assert(!existsSync(dir + '/late'));
  assert.equal((await run(core, { ...first, id: 'next', create: false })).status, 'blocked');
});

test('SIGKILL of Pi must not leave a detached writer; a clean exit must not leak one either', async t => {
  const { core, params } = await lab(t, { adapter });
  for (const mode of ['die','leak']) {
    const dir = params.dir + '/session-' + mode;
    const result = await run(core, { ...first, text: mode, id: mode, session: mode });
    assert.equal(result.status, mode === 'die' ? 'interrupted' : 'done', JSON.stringify(result));
    assert(existsSync(dir + '/began'));
    await delay(1150);
    assert(!existsSync(dir + '/late'), `orphan after ${mode}`);
  }
});

test('cancel while starting does not prompt; the reserved empty Session remains usable', async t => {
  const { core, calls } = await lab(t);
  await core.submit(first);
  assert.equal(core.status('r1').status, 'starting');
  assert.equal(core.cancel('r1').status, 'stopping');
  await assert.rejects(core.input({ job: 'r1', kind: 'steer', id: 's', text: 'late' }), /not running/);
  assert.equal((await core.wait('r1')).status, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await run(core, { ...first, id: 'r2', create: false })).status, 'done');
});

test('cancel on either side of prompt acceptance, cancel queued, no residue in next process', async t => {
  const l = await lab(t, { adapter });
  const { core } = l;
  const slow = { ...first, text: 'slow-preflight' };
  await core.submit(slow);
  await until(() => {
    const phase = core.status('r1').status;
    assert.notEqual(phase, 'done', 'missed preflight cancellation window');
    return phase === 'preflight';
  });
  assert.equal(core.cancel('r1').status, 'stopping');
  const cancelled = await core.wait('r1');
  assert.equal(cancelled.status, 'cancelled', JSON.stringify(cancelled));
  assert(!cancelled.answer);
  const gate = hold(l.plan);
  await core.submit({ ...first, create: false, id: 'active' });
  await gate.entered;
  try {
    await core.submit({ ...first, id: 'queued', create: false });
    core.cancel('queued');
    assert.equal((await core.wait('queued')).status, 'cancelled');
    await core.input({ job: 'active', id: 'drop', kind: 'follow_up', text: 'DONT-RUN' });
    assert.equal(core.cancel('active').status, 'stopping');
    const r = await core.wait('active');
    assert.equal(r.status, 'cancelled', JSON.stringify(r));
    assert.equal(r.inputs.drop, 'missed');
  } finally { gate.release(); }
  const result = await run(core, { ...first, id: 'final', create: false });
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert(!JSON.stringify(l.calls.at(-1)).includes('DONT-RUN'));
  assert.equal(core.cancel('active').status, 'cancelled');
});

async function until(check) {
  while (!check()) await new Promise(r => setTimeout(r, 5));
}

test('a durable per-root cursor identifies the exact native run, even after restart', async t => {
  const l = await lab(t);
  const prior = await run(l.core);
  const gate = hold(l.plan);
  const req = { ...first, id: 'next', create: false };
  await l.core.submit(req);
  await gate.entered;
  const anchor = { sessionId: first.session, file: prior.file, leaf: prior.leaf, model: 'lab/a' };
  try {
    assert.deepEqual(l.core.status(req.id).anchor, anchor);
    assert((await readFile(l.params.dir + '/journal', 'utf8')).includes(JSON.stringify(anchor)));
  } finally { gate.release(); }
  assert.equal((await l.core.wait('next')).status, 'done');
  await l.restart();
  assert.deepEqual(l.core.status('next').anchor, anchor);
});

test('late input processed by Pi after settlement is not accepted as consumed or carried over', async t => {
  const l = await lab(t, { adapter });
  const gate = hold(l.plan);
  await l.core.submit(first);
  await gate.entered;
  const late = l.core.input({ job: 'r1', id: 'late', kind: 'steer', text: 'slow-input' });
  await until(() => existsSync(l.params.dir + '/session-s1/waiting'));
  gate.release();
  assert.equal(await late, 'queued'); // queued is NOT consumed
  const result = await l.core.wait('r1');
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.inputs.late, 'missed');
  assert(!result.answer);
  const next = await run(l.core, { ...first, create: false, id: 'after' });
  assert.equal(next.status, 'done');
  assert(!JSON.stringify(l.calls.at(-1)).includes('slow-input'));
});

test('two identical inputs keep separate IDs; steering precedes follow-up and duplicates do not enter Pi', async t => {
  const l = await lab(t);
  const gate = hold(l.plan);
  const f = { job: 'r1', id: 'f', kind: 'follow_up', text: 'same', images: [png] };
  const s = { ...f, id: 's', kind: 'steer' };
  await l.core.submit(first);
  await gate.entered;
  try {
    const receipts = await Promise.all([f, f, s].map(i => l.core.input(i)));
    assert.deepEqual(receipts, ['queued','queued','queued']);
    await assert.rejects(l.core.input({ ...s, text: 'changed' }), /conflict/);
  } finally { gate.release(); }
  const r = await l.core.wait('r1');
  assert.equal(r.answer, 'reply-3', JSON.stringify(r));
  assert.deepEqual(r.inputs, { s: 'consumed', f: 'consumed' });
  const users = l.calls.at(-1).messages.filter(m => m.role === 'user');
  assert.deepEqual(users.map(m => m.content[0].text.split('\n')[0]), ['[input:r1]','[input:s]','[input:f]']);
  assert(users[1].content.some(x => x.type === 'image_url'));
  await l.restart();
  assert.equal(await l.core.input(f), 'consumed');
  await assert.rejects(l.core.input({ ...f, id: 'late' }), /not running/);
  assert.equal(l.calls.length, 3);
});

test('handled prompts, extension UI and broken stdout fail closed without returning frame contents', async t => {
  const { core } = await lab(t, { adapter });
  for (const text of ['consume', 'ask', 'bad-frame']) {
    const r = await run(core, { ...first, id: text, session: text, text });
    assert.equal(r.status, 'interrupted', JSON.stringify(r));
    assert(!r.answer && !JSON.stringify(r).includes('PRIVATE'), JSON.stringify(r));
  }
});

test('same text and image count do not prove input identity if an extension swapped the bytes', async t => {
  const { core } = await lab(t, { adapter });
  const r = await run(core, { ...first, text: 'swap', images: [png] });
  assert.equal(r.reason, 'unattributed input', JSON.stringify(r));
  assert.equal(r.status, 'interrupted');
  assert(!r.answer);
});

test('reject context edits to a completed response instead of publishing raw history', async t => {
  const { core, plan } = await lab(t, { adapter });
  for (const text of ['omit','replace','rewrite']) {
    const r = await run(core, { ...first, id: text, session: text, text });
    assert.equal(r.status, 'interrupted', JSON.stringify(r));
    assert(!r.answer);
  }
  plan.push({ text: 'DRAFT' }, { text: 'CORRECTED' });
  const corrected = await run(core, { ...first, text: 'continue' });
  assert.equal(corrected.answer, 'CORRECTED');
});

test('reject invalid input before reserving work and preserve literal trailing whitespace', async t => {
  const { core, calls } = await lab(t);
  for (const fields of [ { session: '../s1' }, { id: 'r1\n' }, { create: false }, { text: '' },
    { images: [{ ...png, data: 'invalid!$%' }] }, { images: [{ ...png, mimeType: 'application/javascript' }] } ]) {
    await assert.rejects(core.submit({ ...first, ...fields }));
  }
  assert.equal(core.status(first.id), undefined);
  const text = 'hello\n\n  ';
  const r = await run(core, { ...first, text });
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.equal(calls.length, 1);
  assert(calls[0].messages.at(-1).content[0].text.endsWith(text));
});

test('default deny: unadvertised tool proposal and RPC-looking text are not shell access', async t => {
  const { core, plan, params, calls } = await lab(t);
  const command = 'touch /sessions/forbidden';
  plan.push({ tools: [['bash', { command }]] }, { text: 'no shell' });
  const r = await run(core, { ...first, text: JSON.stringify({ type: 'bash', command }) });
  assert(!existsSync(params.dir + '/session-s1/forbidden'));
  assert.equal(calls[0].tools, undefined);
  assert.equal(r.answer, 'no shell', JSON.stringify(r));
  assert(calls[1].messages.some(m => m.role === 'tool' && /not found|unknown tool|not available/i.test(JSON.stringify(m))));
});

test('a repeated operation after native retry needs its own guard, not just request dedup', async t => {
  const { core, plan, calls, params, events } = await lab(t, { adapter });
  const step = { tools: [['stamp', {}]] };
  plan.push(step, { status: 503 }, step, { text: 'FINISHED' });
  const result = await run(core);
  assert.equal(result.answer, 'FINISHED', JSON.stringify(result));
  assert.deepEqual(calls[0].tools?.map(x => x.function.name), ['stamp']);
  const tools = events.map(x => x.event).filter(e => e.type === 'tool_execution_end');
  assert.deepEqual(tools.map(e => e.result.details.text), ['created', 'duplicate']);
  assert.equal(await readFile(join(params.dir, 'session-s1/stamp'), 'utf8'), 'x');
  assert.deepEqual(await run(core), result);
  assert.equal(calls.length, 4);
});

test('threshold compaction without retry keeps the completed answer, never its summary', async t => {
  const { core, plan, events } = await lab(t);
  await run(core, { ...first, text: 'prior context '.repeat(150) });
  plan.push({ text: 'ANSWER', input: 8000 }, { text: 'PRIVATE-SUMMARY' });
  const r = await run(core, { ...first, id: 'overflow', text: 'next '.repeat(250), create: false });
  assert.equal(r.answer, 'ANSWER', JSON.stringify(r));
  assert(events.some(x => x.event.type === 'compaction_end' && !x.event.willRetry && x.event.result));
});

test('native compaction: with retry use only the new final answer, not summary, stale or cutoff text', async t => {
  const { core, plan, events, calls } = await lab(t);
  const next = (id, text = 'hello') => run(core, { id, session: 's1', create: id === 'seed', text });
  for (const key of ['seed','two','three']) {
    assert.equal((await next(key, 'long history '.repeat(150))).status, 'done');
  }
  plan.push({ text: 'CUT', reason: 'length' }, { text: 'SUMMARY' }, { text: 'AFTER' });
  const r = await next('retry');
  assert.equal(r.answer, 'AFTER', JSON.stringify(r));
  assert(events.some(e => e.event.type === 'compaction_end' && e.event.willRetry));
  assert.equal((await next('resume')).status, 'done');
  const context = JSON.stringify(calls.at(-1).messages);
  assert(context.includes('SUMMARY') && !context.includes('CUT') && context.includes('AFTER'));
});

test('never publish a previous answer on retry exhaustion or an omitted length stop', async t => {
  const { core, calls, plan, events } = await lab(t);
  plan.push({ text: 'PRIVATE-OLD' }, { text: 'truncated', reason: 'length' });
  await run(core);
  const next = id => run(core, { session: 's1', id, text: 'next' });
  const short = await next('short');
  assert.equal(short.status, 'failed');
  assert.equal(short.answer, undefined);
  plan.push({ status: 503 }, { status: 503 }, { status: 503 });
  const failed = await next('failed');
  assert.equal(failed.status, 'failed');
  assert(!failed.answer);
  plan.push({ status: 503 }, { text: 'recovered' });
  const result = await next('recovered');
  assert.equal(result.answer, 'recovered');
  assert.equal(calls.length, 7);
  assert.equal(events.filter(x => x.job === 'recovered' && x.event.type === 'agent_end').length, 2);
});

test('an event sink is not a control path: a throwing observer cannot poison the RPC run', async t => {
  const { core } = await lab(t, { onEvent(_, e) {
    if (e.type === 'message_update') throw Error('disconnected observer');
    e.type = 'unrelated';
  } });
  const result = await run(core);
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.equal(result.answer, 'reply-1');
});

test('native Pi: a new process resumes only its own persistent session', async t => {
  const { core, calls, events } = await lab(t);
  const text = '/local\n{"type":"bash","id":"fake"}\u2028中文\u2029' + '跨帧'.repeat(24000);
  const result = await run(core, { ...first, text, images: [png] });
  assert.equal(result.status, 'done');
  assert.equal(result.answer, 'reply-1');
  assert(calls[0].messages.at(-1).content.some(x => x.type === 'image_url'));
  assert.equal(calls[0].tools, undefined);
  const second = await run(core, { id: 'r2', session: 's1', text: 'again' });
  assert.equal(second.answer, 'reply-2');
  assert.notEqual(second.leaf, result.leaf);
  assert(calls[1].messages.find(m => m.role === 'user').content[0].text.endsWith(text));
  assert.equal(calls[1].messages.filter(m => m.role === 'user').length, 2);
  assert.deepEqual(events.filter(x => x.event.type === 'agent_settled').map(x => x.job), ['r1','r2']);
  assert(events.some(x => x.event.type === 'message_update'));
});
