import test from 'node:test';
import assert from 'node:assert/strict';
import example from '../examples/bridge.json' with { type: 'json' };
import { route, openHandoff } from '../src/handoff.mjs';
import { mkdtemp, readFile } from 'node:fs/promises';

const { target, peer } = example;
const tag = `<@${target.user}>`;
const ts = '1797600123.000010';
function message(text, actor = 'peer', patch = {}, outer = {}) {
  const sender = actor === 'peer' ? { user: peer.user, bot_id: peer.bot, app_id: peer.app } : { user: target.owner };
  return { type: 'event_callback', event_id: 'Ev1', api_app_id: target.app, team_id: target.team,
    is_ext_shared_channel: false, event: { type: 'app_mention', channel: target.channel, ts, ...sender,
      text: `${tag} ${text}`, ...patch }, ...outer };
}

async function fixture(t) {
  assert.equal(process.cwd(), '/source');
  const dir = await mkdtemp('/lab/probe-') + '/state';
  let now = 1797600124000;
  const cfg = { dir, project: '/lab', target, peer, clock: () => now };
  const l = { cfg, tick(n) { now += n; }, c: await openHandoff(cfg, true),
    async restart() { await l.c.close(); l.c = await openHandoff(cfg); } };
  t.after(() => l.c?.close());
  return l;
}
const teamThread = '1797600000.000001';
const ask = (id = 'R1', mode = '即时', patch, outer) => message(`核验 ${id} ${mode}`, 'peer', { thread_ts: teamThread, ...patch }, outer);
const posted = (body, when = '1797600125.000111') => ({ ok: true, channel: body.channel, ts: when,
  message: { user: target.user, text: body.text, thread_ts: body.thread_ts, ts: when } });
const echo = (id, code, n = 1, patch, actor = 'peer') => message(`确认 ${id} ${code}`, actor,
  { ts: `1797600126.00000${n}`, thread_ts: teamThread, ...patch }, { event_id: `EvEcho${n}` });

test('missing, malformed or overlapping identities cannot even initialize a history', async () => {
  assert.equal(process.cwd(), '/source');
  const dir = await mkdtemp('/lab/unbound-') + '/state';
  const config = { project: '/lab', dir, target, peer };
  for (const patch of [
    { user: target.user }, { user: target.owner }, { user: [peer.user] }, { app: target.app },
    { app: target.relay }, { bot: undefined }, { bot: peer.user },
  ]) await assert.rejects(openHandoff({ ...config, peer: { ...peer, ...patch } }, true), /identit/);
  for (const patch of [
    { user: target.owner }, { owner: 'display-name' }, { relay: target.app }, { team: undefined }, { channel: 'DCHAT' },
  ]) await assert.rejects(openHandoff({ ...config, target: { ...target, ...patch } }, true), /identit/);
  await (await openHandoff(config, true)).close(); // all negative checks preceded directory creation
});

test('Peer dispatch, frozen native reply, proof from the same bot and thread; receipts are terminal', async t => {
  const l = await fixture(t);
  assert.equal(await l.c.receive(ask()), 'taken');
  assert.equal(l.c.status('R1').delivery, 'pending');
  await l.restart();
  let body;
  assert(await l.c.sendOne(async b => { body = b; return posted(b); }));
  assert.equal(body.channel, target.channel);
  assert.equal(body.thread_ts, teamThread);
  assert.equal(body.reply_broadcast, false);
  assert.equal(body.mrkdwn, true);
  assert(body.text.startsWith(`<@${peer.user}> `));
  assert.equal(body.text.match(/<@/g).length, 1);
  const code = /确认 R1 ([a-f0-9]{32})$/.exec(body.text)?.[1];
  assert(code);
  assert.equal(l.c.status('R1').delivery, 'posted');
  assert(!l.c.status('R1').confirmed);
  await l.restart();
  for (const e of [echo('R1', code, 1, {}, 'owner'), echo('R1', code, 2, { thread_ts: '1797600001.000000' }),
    echo('R1', '0'.repeat(32), 3), echo('R2', code, 4), echo('R1', code, 5, { ts: '1797600124.000009' }),
    echo('R1', code, 6, { user: target.user }), echo('R1', code, 7, { bot_id: 'BOTHER' })]) {
    await l.c.receive(e);
    assert(!l.c.status('R1').confirmed);
  }
  assert.equal(await l.c.receive(echo('R1', code, 8)), 'echo');
  await l.restart();
  assert.equal(l.c.status('R1').confirmed, true);
  assert.equal(await l.c.receive(echo('R1', code, 8)), 'duplicate');
  assert.equal(await l.c.receive(ask()), 'duplicate');
  l.tick(999999);
  assert.equal(await l.c.sendOne(assert.fail), false);
  assert(!(await readFile(l.cfg.dir + '/journal', 'utf8')).includes(code));
});

test('durable event, timestamp and business keys: changed threads never reroute; only one probe per mode/thread', async t => {
  const l = await fixture(t);
  const next = (id, n, patch = {}, mode = '即时') => ask(id, mode, { ts: `1797600123.00001${n}`, ...patch }, { event_id: 'Ev' + n });
  await assert.rejects(openHandoff(l.cfg), /locked/);
  assert.deepEqual(await Promise.all([ask(), ask(), next('R1', 2)].map(l.c.receive)), ['taken','duplicate','duplicate']);
  assert.equal(await l.c.receive(next('R2', 3, { thread_ts: '1797600001.000001' }, '即时')), 'taken');
  for (const e of [next('R1', 4, { thread_ts: '1797600002.000001' }), next('R1', 5, {}, '延迟'), next('R3', 6)])
    assert.equal(await l.c.receive(e), 'refused');
  await l.restart();
  assert.equal(await l.c.receive(next('R4', 2, {}, '延迟')), 'duplicate');
  assert.equal(await l.c.receive(next('R5', 7, { ts }, '延迟')), 'duplicate');
  assert.equal(await l.c.receive(next('R6', 8)), 'refused');
  assert.equal(await l.c.receive(next('R3', 9, { thread_ts: '1797600003.000001' })), 'refused');
  assert.equal(l.c.status('R3').delivery, 'refused');
  const posts = [], post = async b => { posts.push(b); return posted(b); };
  await Promise.all(Array.from({ length: 20 }, () => l.c.sendOne(post)));
  l.tick(1001);
  await l.c.sendOne(post);
  assert.deepEqual(posts.map(x => x.thread_ts), [teamThread, '1797600001.000001']);
  assert.notEqual(posts[0].text.slice(-32), posts[1].text.slice(-32));
  await l.c.close();
  await assert.rejects(openHandoff({ ...l.cfg, peer: { ...peer, bot: 'BNEW' } }), /mismatch/);
});

test('delayed wake probe is not created or sent early, survives restart, and never asserts an agent run', async t => {
  const l = await fixture(t);
  await l.c.receive(ask('L1', '延迟'));
  await l.restart();
  l.tick(119999);
  assert.equal(await l.c.sendOne(assert.fail), false);
  assert.equal(l.c.status('L1').attempts, 0);
  l.tick(1);
  let code;
  await l.c.sendOne(async b => {
    code = b.text.slice(-32);
    return posted(b, '1797600245.000111');
  });
  await l.c.receive(echo('L1', code, 1));
  assert.equal(l.c.status('L1').confirmed, false);
  await l.c.receive(echo('L1', code, 2, { ts: '1797600246.000111' }));
  assert.equal(l.c.status('L1').confirmed, true);
  assert.equal(l.c.status('L1').awakened, undefined);
});

test('ambiguous Web API responses never assert posting or confirmation, even if the bot echoed the nonce', async t => {
  const l = await fixture(t);
  const cases = [() => { throw Error('lost after write'); }, () => ({ ok: true }), () => ({ ok: false, error: 'internal_error' }),
    r => ({ ...r, channel: 'CWRONG' }), r => ({ ...r, ts: ts }),
    ...[{ thread_ts: ts }, { user: peer.user }, { ts }, { text: `&lt;@${peer.user}&gt;` }, { mrkdwn: false },
      { bot_profile: { app_id: peer.app } }].map(patch => r => ({ ...r, message: { ...r.message, ...patch } }))];
  for (const [i, alter] of cases.entries()) {
    const id = 'R' + i, thread = `1797600100.${String(i).padStart(6, '0')}`;
    l.tick(1001);
    await l.c.receive(ask(id, '即时', { ts: `1797600123.${String(i).padStart(6, '0')}`, thread_ts: thread }, { event_id: 'EvReq'+i }));
    let code;
    await l.c.sendOne(async b => { code = b.text.slice(-32); return alter(posted(b)); });
    const reply = echo(id, code, 1, { ts: `1797600126.${String(i).padStart(6, '0')}`, thread_ts: thread });
    await l.c.receive({ ...reply, event_id: 'EvEcho' + i });
    await l.restart();
    const s = l.c.status(id);
    assert.deepEqual([s.delivery, !!s.echo, s.confirmed, s.attempts], ['unknown',true,false,1], id);
  }
  l.tick(1000);
  assert.equal(await l.c.sendOne(assert.fail), false);
});

test('aliases stay deduplicated after restart, and slow I/O cannot turn into a posting burst', async t => {
  const l = await fixture(t);
  await l.c.receive(ask());
  await l.c.receive(ask('R1', '即时', {}, { event_id: 'EvAlias' }));
  await l.restart();
  const other = { ts: '1797600124.000001', thread_ts: '1797600100.000001' };
  assert.equal(await l.c.receive(ask('OTHER', '即时', other, { event_id: 'EvAlias' })), 'duplicate');
  assert.equal(l.c.status('OTHER'), undefined);
  await l.c.receive(message('status R1', 'owner', { ts: '1797600124.000003' }, { event_id: 'EvOwner' }));
  await l.c.sendOne(async b => { l.tick(4000); return posted(b); });
  await l.restart();
  assert.equal(await l.c.sendOne(assert.fail), false);
  l.tick(1000);
  let reply;
  await l.c.sendOne(async b => { reply = b; return posted(b); });
  assert(reply.text.includes('pending') && !reply.text.includes('<@')); // status frozen at receipt, not recomputed at send
});

test('only an explicit 429 is retryable, across restart and respecting Retry-After and a hard cap', async t => {
  const l = await fixture(t);
  await l.c.receive(ask());
  const codes = [];
  for (let i = 1; i <= 3; i++) {
    assert(await l.c.sendOne(async b => { codes.push(b.text.slice(-32)); return { rateLimit: 5 }; }));
    await l.restart();
    l.tick(4999);
    assert.equal(await l.c.sendOne(assert.fail), false);
    l.tick(1);
    assert.equal(l.c.status('R1').delivery, i === 3 ? 'failed' : 'pending');
    assert.equal(await l.c.receive(echo('R1', codes.at(-1), i)), 'refused');
  }
  assert.equal(new Set(codes).size, 3);
  assert.equal(await l.c.sendOne(assert.fail), false);
});

test('rendered blocks must agree with fallback text; a quoted or escaped tag is not a native mention', async t => {
  const rich = (first, text) => [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [first, { type: 'text', text }] }] }];
  const cmd = '核验 R1 即时';
  const e = ask();
  const user = { type: 'user', user_id: target.user };
  e.event.blocks = rich(user, ' ' + cmd);
  assert.equal(route(example, e).actor, 'peer');
  for (const blocks of [rich(user, ' different'), rich({ type: 'text', text: tag }, ' ' + cmd),
    rich({ ...user, user_id: 'UOTHER' }, ' ' + cmd), [{ type: 'rich_text_quote' }]]) {
    assert.equal(route(example, ask('R1', '即时', { blocks })), undefined);
  }
  const l = await fixture(t);
  await l.c.receive(e);
  await l.c.sendOne(async body => {
    const data = posted(body);
    data.message.blocks = rich({ type: 'text', text: `<@${peer.user}>` }, body.text.slice(body.text.indexOf(' ')));
    return data;
  });
  assert.equal(l.c.status('R1').delivery, 'unknown');
});

test('native app_mention: exact owner or pinned peer triple only, never names, relay, quotes or another bot', () => {
  const command = '核验 R-1 即时';
  const read = (patch, outer, actor = 'peer') => route(example, message(command, actor, patch, outer));
  assert.equal(read({}).actor, 'peer');
  assert.equal(read({}).thread, ts);
  assert.equal(read({ subtype: 'bot_message', app_id: undefined,
    bot_profile: { id: peer.bot, app_id: peer.app, team_id: target.team } }).id, 'R-1');
  assert.equal(route(example, message('ping', 'owner')).actor, 'owner');
  for (const patch of [{ user: undefined }, { bot_id: undefined }, { app_id: undefined }, { app_id: 'AOTHER' },
    { user: target.user }, { user: target.owner }, { user: 'UUNKNOWN', username: 'peer' }, { bot_id: 'BOTHER' },
    { bot_profile: { id: 'BOTHER' } }, { bot_profile: { app_id: target.app } }, { bot_profile: { team_id: 'TOTHER' } },
    { user_team: 'TOTHER' }, { source_team: 'TOTHER' }, { team: 'TOTHER' }, { channel: 'COTHER' },
    { channel_type: 'im' }, { type: 'message' }, { subtype: 'message_changed' }, { edited: {} }, { hidden: true },
    { thread_ts: 'bad' }, { thread_ts: '1797600124.000000' }, { text: `quote ${tag} ${command}` },
    { text: `&lt;@${target.user}&gt; ${command}` }, { text: `@Pi ${command}` }, { text: `${tag}${command}` },
    { text: `${tag} ${command}\n<@UOTHER>` }, { text: `${tag} 核验 <!here> 即时` }, { text: `${tag} ping` }]) {
    assert.equal(read(patch), undefined, JSON.stringify(patch));
  }
  for (const outer of [{ type: 'message' }, { event_id: '' }, { team_id: 'TOTHER' }, { api_app_id: peer.app },
    { context_team_id: 'TOTHER' }, { is_ext_shared_channel: true }]) assert.equal(read({}, outer), undefined);
  for (const patch of [{ user: target.user }, { bot_id: peer.bot }, { app_id: target.relay }, { bot_profile: {} },
    { subtype: 'bot_message' }, { text: `${tag} ${command}` }, { text: `${tag} 确认 R-1 ${'a'.repeat(32)}` }])
    assert.equal(route(example, message('ping', 'owner', patch)), undefined);
});
