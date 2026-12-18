import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, chmod, truncate } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pkg } from '../src/rpc.mjs';
import example from '../examples/bridge.json' with { type: 'json' };
import { openHandoff } from '../src/handoff.mjs';
import { runBridge } from '../src/bridge.mjs';
import { intercept, lab as provider } from './lab.mjs';

// Only the test server uses ws (from Pi). Real Node fetch/WebSocket clients, private loopback.
const { WebSocketServer } = createRequire(pkg + '/package.json')('ws');
const { target, peer } = example, piBot = 'BPI123';
const tokens = { bot: 'xoxb-fixture', app: 'xapp-fixture' };
const ts = '1797600100.000001';
const hello = { type: 'hello', connection_info: { app_id: target.app }, num_connections: 1 };
const packet = (envelope_id, text = '核验 TEST 即时', event = {}, event_id = 'EvTest') => ({ type: 'events_api', envelope_id,
  payload: { type: 'event_callback', event_id, team_id: target.team, api_app_id: target.app, is_ext_shared_channel: false,
    event: { type: 'app_mention', channel: target.channel, user: peer.user, bot_id: peer.bot,
      bot_profile: { id: peer.bot, app_id: peer.app, team_id: target.team }, text: `<@${target.user}> ${text}`, ts, ...event } } });
const owner = { user: target.owner, bot_id: undefined, bot_profile: undefined };
async function until(fn) {
  for (let i = 0; i < 500; i++) { if (fn()) return; await sleep(10); }
  throw Error('loopback observation timed out: ' + fn);
}
async function lab(t, options = {}) {
  assert.equal(process.cwd(), '/source');
  const dir = await mkdtemp('/lab/socket-') + '/state';
  const sockets = [], posts = [], acks = [], events = [], methods = [];
  const server = createServer(async (req, res) => {
    const method = req.url.split('/').at(-1);
    methods.push(method);
    assert.equal(req.headers.authorization, 'Bearer ' + (method === 'apps.connections.open' ? tokens.app : tokens.bot));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const ok = result => res.end(JSON.stringify({ ok: true, ...result }));
    if (method === 'auth.test') return ok({ team_id: target.team, user_id: target.user, bot_id: piBot, ...options.auth });
    if (method === 'apps.connections.open') return ok({ url: options.url ?? 'wss://wss-primary.slack.com/link/?ticket=secret' });
    assert.equal(method, 'chat.postMessage');
    posts.push(body);
    const result = { channel: body.channel, ts: '1797600102.000002', message: { text: body.text, user: target.user,
      bot_id: piBot, ts: '1797600102.000002', thread_ts: body.thread_ts } };
    if (options.post) return options.post({ res, body, ok, result });
    ok(result);
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', ws => {
    sockets.push(ws);
    ws.on('message', data => acks.push({ socket: sockets.indexOf(ws), ...JSON.parse(data.toString()) }));
    ws.send(JSON.stringify(options.hello ?? hello));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  const cfg = { dir, project: '/lab', target, peer, chat: options.chat, report: e => events.push(e) };
  const io = { retryMs: 25, pollMs: 10, idleMs: options.idleMs ?? 5000,
    fetch(url, init) {
      assert.match(url, /^https:\/\/slack\.com\/api\/(auth\.test|apps\.connections\.open|chat\.postMessage)$/);
      assert.equal(init.redirect, 'error');
      return fetch(`http://${host}${new URL(url).pathname}`, init);
    },
    dial(url) { assert.equal(url, 'wss://wss-primary.slack.com/link/?ticket=secret'); return new WebSocket(`ws://${host}`); },
  };
  await (await openHandoff(cfg, true)).close();
  let controller, worker;
  const start = () => {
    controller = new AbortController();
    worker = runBridge({ ...cfg, tokens, signal: controller.signal }, io);
    worker.catch(() => {});
    return worker;
  };
  const stop = () => { controller?.abort(); return worker; };
  t.after(async () => {
    try { await stop()?.catch(() => {}); } finally {
      for (const ws of sockets) ws.terminate();
      wss.close(); server.closeAllConnections(); server.close();
    }
    for (const word of [tokens.bot, tokens.app, 'ticket=secret']) assert(!JSON.stringify(events).includes(word));
  });
  return { start, stop, params: cfg, sockets, posts, acks, events, methods, port: server.address().port,
    send: data => sockets.at(-1).send(JSON.stringify(data)),
    ready: n => until(() => events.filter(e => e.phase === 'online').length >= n) };
}

test('owner chat: controls, bots, relay, secrets and handoff codes never go to the model', async t => {
  const model = await provider(t);
  await model.core.close();
  const l = await lab(t, { chat: model.params });
  l.start(); await l.ready(1);
  const cases = [
    ['question', {}], ['question', { ...owner, user: 'UOTHER' }], ['question', { ...owner, app_id: target.relay }],
    ['question', { ...owner, bot_id: 'BOTHER' }], ['核验 ABC 即时', owner], ['确认 ABC ' + 'a'.repeat(32), owner],
    ['token xoxb-test-only-value', owner], ['hello <!channel>', owner], ['question', { ...owner, files: [{}] }],
  ];
  for (const [i, [text, patch]] of cases.entries()) l.send(packet('deny' + i, text, patch, 'EvDeny' + i));
  l.send(packet('check', 'status', owner));
  await until(() => l.acks.length === cases.length + 1 && l.posts.length === 1);
  assert.equal(l.events.filter(e => e.phase === 'rejected').length, cases.length);
  assert.equal(model.calls.length, 0);
  assert.match(l.posts[0].text, /对话已启用/);
  assert(!JSON.stringify(l.events).includes('test-only-value'));
});

test('owner chat: ACK before real Pi finishes, safe final reply, no duplicate or cross-thread context after restart', async t => {
  const model = await provider(t);
  await model.core.close();
  const l = await lab(t, { chat: model.params });
  const gate = Promise.withResolvers();
  const prompt = '仅测试问题 ' + '字'.repeat(160);
  model.plan.push({ text: '第一答', hold: () => gate.promise }, { text: '安全回答 <@UPEER> & <!here>' });
  l.start(); await l.ready(1);
  try {
    l.send(packet('ask1', prompt, owner));
    await until(() => l.acks.length === 1);
    assert.equal(l.events.find(e => e.phase === 'ack_queued').decision, 'taken');
    await until(() => model.calls.length === 1);
    l.send(packet('ask2', '下一问', { ...owner, thread_ts: ts, ts: '1797600101.000001' }, 'EvChat2'));
    await until(() => l.acks.length === 2);
    assert.equal(model.calls.length, 1);
    assert.equal(l.posts.length, 0);
  } finally { gate.resolve(); }
  await until(() => l.events.filter(e => e.phase === 'result').length === 2);
  assert.equal(l.posts[0].text, '第一答');
  assert.equal(model.calls[0].tools, undefined);
  assert(JSON.stringify(model.calls[1].messages).includes(prompt));
  assert.equal(l.posts[1].text, '安全回答 &lt;@UPEER&gt; &amp; &lt;!here&gt;');
  assert.equal(l.posts[1].mrkdwn, false);
  assert.equal(l.posts[1].thread_ts, ts);
  await l.stop(); l.start(); await l.ready(2);
  l.send(packet('retry', prompt, owner));
  l.send(packet('more', '接下来呢', { ...owner, thread_ts: ts, ts: '1797600101.000002' }, 'EvChat3'));
  l.send(packet('other', '另一个问题', { ...owner, ts: '1797600101.000003' }, 'EvChat4'));
  await until(() => l.events.filter(e => e.phase === 'result').length === 4);
  assert.equal(model.calls.length, 4);
  assert(JSON.stringify(model.calls[2].messages).includes('安全回答'));
  assert(!JSON.stringify(model.calls[3].messages).includes(prompt));
  assert.equal(l.posts[3].thread_ts, '1797600101.000003');
  assert.equal(l.acks.length, 5);
  assert(!JSON.stringify(l.events).includes(prompt) && !JSON.stringify(l.events).includes('安全回答'));
});

test('real Bridge SIGKILL at acceptance, post intent, HTTP side effect and recorded response', async t => {
  for (const stage of ['take','post','wire','result']) {
    let child;
    const l = await lab(t, { post: ({ res, ok, result }) => {
      if (stage === 'wire' && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL'); res.destroy(); return;
      }
      ok(result);
    } });
    const args = JSON.stringify({ stage, port: l.port, config: l.params });
    child = spawn(process.execPath, ['test/socket-crash.mjs', args], { timeout: 12000, stdio: ['ignore','pipe','inherit'] });
    const closed = once(child, 'close');
    child.stdout.once('data', () => l.send(packet('first')));
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    const before = l.posts.length;
    l.start(); await l.ready(1);
    l.send(packet('redelivery'));
    await until(() => l.acks.some(a => a.envelope_id === 'redelivery'));
    if (stage === 'take') await until(() => l.events.some(e => e.phase === 'result'));
    await sleep(1050);
    await l.stop();
    const store = await openHandoff(l.params);
    const state = store.status('TEST');
    await store.close();
    console.log(JSON.stringify({ case: 'SIGKILL', stage, before, after: l.posts.length,
      attempts: state.attempts, delivery: state.delivery, confirmed: state.confirmed }));
    assert.equal(state.attempts, 1);
    assert.equal(state.delivery, ['post','wire'].includes(stage) ? 'unknown' : 'posted');
    assert.equal(l.posts.length, stage === 'post' ? 0 : 1);
    assert.equal(state.confirmed, false);
  }
});

test('fail closed before receiving on wrong tokens, extra listeners or an untrusted connection URL', async t => {
  for (const options of [{ auth: { user_id: peer.user } }, { auth: { team_id: 'TWRONG' } }, { auth: { bot_id: peer.bot } },
    { hello: { ...hello, num_connections: 2 } }, { hello: { ...hello, connection_info: { app_id: peer.app } } },
    { url: 'wss://wss.slack.com.example.net/link/?ticket=secret' }, { url: 'wss://user@wss.slack.com/link/?ticket=secret' }]) {
    const l = await lab(t, options);
    await assert.rejects(l.start(), /identity|connections|app|URL/);
    assert(!l.events.some(e => e.phase === 'online'));
    assert.equal(l.posts.length + l.acks.length, 0);
  }
});

test('a duplicate must not be ACKed from memory after the durable take was cut out', async t => {
  const l = await lab(t);
  const file = l.params.dir + '/journal', header = await readFile(file);
  const run = l.start(); await l.ready(1);
  l.send(packet('first', '核验 WAIT 延迟'));
  await until(() => l.acks.length === 1);
  await truncate(file, header.length);
  l.send(packet('again', '核验 WAIT 延迟'));
  await Promise.race([run.catch(() => {}), sleep(300)]);
  console.log(JSON.stringify({ case: 'duplicate after live truncate', acks: l.acks.map(x => x.envelope_id) }));
  assert.deepEqual(l.acks.map(x => x.envelope_id), ['first']);
  await assert.rejects(run, /journal|length/);
  assert.deepEqual(await readFile(file), header);
  assert.equal(l.posts.length, 0);
});

test('disconnect during sync: never ACK an old envelope on a new socket; ACK both later redeliveries', async t => {
  const l = await lab(t);
  l.start(); await l.ready(1);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const stub = await intercept(t, l, 'sync', async call => { entered.resolve(); await release.promise; return call(); });
  try {
    l.send(packet('lost'));
    await entered.promise;
    l.sockets[0].terminate();
    await l.ready(2);
    l.send(packet('retry1')); l.send(packet('retry2'));
    assert.equal(l.acks.length, 0);
  } finally { release.resolve(); stub.mock.restore(); }
  await until(() => l.acks.length === 2 && l.posts.length === 1);
  assert.deepEqual(l.acks, [{ socket: 1, envelope_id: 'retry1' }, { socket: 1, envelope_id: 'retry2' }]);
  assert.equal(l.events.filter(e => e.phase === 'take').length, 1);
  console.log(JSON.stringify({ case: 'ACK loss + reconnect', acks: l.acks, posts: l.posts.length }));
});

test('admission sync error: no ACK, no HTTP post; restart and same event execute once', async t => {
  const l = await lab(t);
  const worker = l.start(); await l.ready(1);
  const stub = await intercept(t, l, 'sync', async () => { throw Error('journal EIO'); });
  l.send(packet('failed'));
  await assert.rejects(worker, /EIO|journal|admission/);
  stub.mock.restore();
  assert.equal(l.acks.length + l.posts.length, 0);
  l.start(); await l.ready(2);
  l.send(packet('retry'));
  await until(() => l.posts.length === 1 && l.acks.length === 1);
  assert.deepEqual(l.acks, [{ socket: 1, envelope_id: 'retry' }]);
});

test('transport ACK for ignored traffic never constitutes acceptance, only direct owner ping replies', async t => {
  const l = await lab(t);
  l.start(); await l.ready(1);
  l.send(packet('self', 'ping', { ...owner, user: target.user }));
  l.send(packet('relay', 'ping', { ...owner, app_id: target.relay }));
  l.send(packet('notMention', 'ping', { ...owner, type: 'message' }));
  l.send(packet('owner', 'ping', owner));
  await until(() => l.acks.length === 4 && l.posts.length === 1);
  const [p] = l.posts;
  assert.equal(p.thread_ts, ts);
  assert(!p.mrkdwn && !p.text.includes('<@') && p.text.includes('pong'));
  assert.equal(l.events.filter(e => e.phase === 'take').length, 1);
});

test('rejected events explain the failing check without exposing identifiers, messages or challenge bytes', async t => {
  const l = await lab(t);
  l.start(); await l.ready(1);
  const code = 'abcdef01'.repeat(4), body = `确认 PRIVATE ${code}`;
  const cases = [
    ['workspace', {}, { team_id: 'TPRIVATE' }], ['recipient', {}, { api_app_id: 'APRIVATE' }],
    ['channel', { channel: 'CPRIVATE' }], ['event', { type: 'message' }], ['self', { user: target.user }],
    ['relay', { ...owner, app_id: target.relay }], ['sender', { user: 'UPRIVATE' }],
    ['peer_bot', { bot_id: undefined }], ['peer_app', { bot_profile: undefined }],
    ['peer_profile', { bot_profile: { id: 'BPRIVATE', app_id: peer.app } }],
    ['team_conflict', { user_team: 'TPRIVATE' }], ['mention', { text: '&lt;@PRIVATE&gt; ' + body }],
    ['blocks', { blocks: [{ type: 'rich_text_quote' }] }], ['content', { files: [{}] }],
    ['command', { text: `<@${target.user}> ${code}` }], ['receipt', {}],
  ];
  for (const [reason, event, outer] of cases) {
    const m = packet('privateEnvelope' + reason, body, event, 'EvPrivate');
    Object.assign(m.payload, outer);
    l.send(m);
  }
  await until(() => l.acks.length === cases.length);
  const diagnostics = l.events.filter(e => e.phase === 'rejected');
  assert.deepEqual(diagnostics.map(e => e.reason), cases.map(c => c[0]));
  assert.equal(diagnostics.find(e => e.reason === 'peer_app').hasProfileApp, false);
  assert.equal(diagnostics.find(e => e.reason === 'peer_bot').hasBot, false);
  for (const value of [...Object.values(target), ...Object.values(peer), ts, code, 'private', body])
    assert(!JSON.stringify(l.events).toLowerCase().includes(value.toLowerCase()), value);
  assert.equal(l.posts.length, 0);
  assert.equal(l.events.filter(e => e.phase === 'ack_queued').length, cases.length);
});

test('accepted by HTTP peer, response lost: retain unknown + separate echo, no blind retry after restart', async t => {
  const l = await lab(t, { post: ({ res }) => res.destroy() });
  l.start(); await l.ready(1);
  l.send(packet('take'));
  await until(() => l.events.some(x => x.phase === 'result'));
  const nonce = l.posts[0].text.slice(-32);
  l.send(packet('echo', `确认 TEST ${nonce}`, { thread_ts: ts, ts: '1797600104.000001' }, 'EvEcho'));
  await until(() => l.acks.length === 2);
  const proof = l.events.find(e => e.phase === 'echo');
  assert.equal(proof.delivery, 'unknown');
  assert(!proof.confirmed && proof.echo);
  await l.stop(); l.start(); await l.ready(2);
  l.send(packet('retry'));
  await until(() => l.acks.length === 3);
  await sleep(1100);
  assert.equal(l.posts.length, 1);
  console.log(JSON.stringify({ case: 'reply lost', peerEcho: true, delivery: proof.delivery,
    confirmed: proof.confirmed, postsAfterRestart: l.posts.length }));
});

test('server ping heartbeat, idle loss, planned rotation and link disable', async t => {
  const l = await lab(t, { idleMs: 500 });
  const worker = l.start(); await l.ready(1);
  let pongs = 0;
  l.sockets[0].on('pong', () => pongs++);
  for (let i = 0; i < 7; i++) { l.sockets[0].ping(); await sleep(110); }
  assert.equal(l.sockets.length, 1);
  assert.equal(pongs, 7);
  await l.ready(2);
  l.send({ type: 'disconnect', reason: 'refresh_requested' });
  await l.ready(3);
  l.send({ type: 'disconnect', reason: 'link_disabled' });
  await assert.rejects(worker, /disabled/);
  assert.equal(l.posts.length, 0);
});

test('HTTP 429 honors Retry-After, 5xx and redirects never replay or forward a bearer token', async t => {
  const times = [];
  const l = await lab(t, { post: ({ res, ok, result }) => {
    times.push(Date.now());
    if (times.length === 1) res.writeHead(429, { 'retry-after': '1' }).end('rate limited');
    else if (times.length === 2) ok(result);
    else if (times.length === 3) res.writeHead(503).end('unknown');
    else res.writeHead(307, { location: '/forbidden' }).end();
  } });
  l.start(); await l.ready(1);
  l.send(packet('one'));
  await until(() => l.events.some(e => e.delivery === 'posted'));
  assert(times[1] - times[0] >= 1000);
  for (const i of [2,3]) l.send(packet('env' + i, 'ping', { ...owner, ts: `1797600100.00000${i}` }, 'EvOwner' + i));
  await until(() => l.events.filter(e => e.phase === 'result').length === 4);
  assert.deepEqual(l.events.filter(e => e.phase === 'result').map(e => e.delivery), ['pending','posted','unknown','unknown']);
  assert(!l.methods.includes('forbidden'));
});

test('Flash CLI requires explicit separate initialization, a valid binding and a key; ordinary init stays model-free', async () => {
  assert.equal(process.cwd(), '/source');
  const base = await mkdtemp('/lab/flash-cli-'), config = base + '/bridge.json';
  const binding = { ...example, project: '/lab', dir: base + '/state' };
  const write = obj => writeFile(config, JSON.stringify(obj), { mode: 0o600 });
  const cmd = (mode, key = 'dummy-not-a-real-key') => spawnSync(process.execPath,
    ['src/bridge.mjs', mode, config], { encoding: 'utf8', env: { ...process.env, DEEPSEEK_API_KEY: key }, timeout: 3000 });
  await write(binding);
  assert.equal(cmd('init-flash').status, 1);
  assert.equal(cmd('init', '').status, 0);
  assert.equal(cmd('init-flash', '').status, 1);
  await write({ ...binding, project: '/tmp' });
  assert.equal(cmd('init-flash').status, 1);
  await write(binding);
  assert.equal(cmd('init-flash').status, 0);
  assert.equal(cmd('init-flash').status, 1);
  assert(!(await readFile(binding.dir + '/flash/journal', 'utf8')).includes('dummy-not-a-real-key'));
  assert.deepEqual(JSON.parse(cmd('status', '').stdout), []);
});

test('manual CLI binds operator identity and project, never cwd or source layout; only live reads private tokens', async () => {
  assert.equal(process.cwd(), '/source');
  const base = await mkdtemp('/lab/cli-'), config = base + '/bridge.json', path = base + '/tokens';
  const binding = { ...example, project: '/lab', dir: base + '/state' };
  const write = (file, data) => writeFile(file, JSON.stringify(data), { mode: 0o600 });
  const cmd = mode => spawnSync(process.execPath,
    ['/source/src/bridge.mjs', mode, config, ...(mode === 'live' ? [path] : [])],
    { cwd: '/tmp', encoding: 'utf8', timeout: 3500 });
  await write(config, binding);
  assert.equal(cmd('status').status, 1);
  assert.equal(cmd('init').status, 0);
  assert.equal(cmd('init').status, 1);
  assert.equal(cmd('status').status, 0);
  for (const patch of [{ project: '/tmp' }, { project: undefined }, { project: '/lab/../lab' },
    ...Object.keys(example.target).map(k => ({ target: { ...example.target, [k]: example.target[k][0] + 'ALT' } })),
    ...Object.keys(example.peer).map(k => ({ peer: { ...example.peer, [k]: example.peer[k][0] + 'ALT' } }))]) {
    await write(config, { ...binding, ...patch });
    assert.equal(cmd('status').status, 1);
  }
  await write(config, binding);
  for (const project of [undefined, '/tmp']) {
    await write(path, { ...tokens, project });
    const p = cmd('live');
    assert.equal(p.status, 1);
    assert.match(p.stderr, /token configuration/);
    assert(!p.stderr.includes(tokens.bot));
  }
  await write(path, { ...tokens, project: binding.project });
  await chmod(path, 0o644);
  assert.match(cmd('live').stderr, /private/);
  await chmod(path, 0o600);
  await write(base + '/receiver.lock', {});
  assert.match(cmd('live').stderr, /receiver lock/);
  await chmod(config, 0o644);
  assert.match(cmd('status').stderr, /private/);
});

test('Socket Mode over loopback: ACK after sync, real mention in original thread, early echo, restart and ACK retry', async t => {
  const gate = Promise.withResolvers(), waiting = Promise.withResolvers(), response = Promise.withResolvers();
  const l = await lab(t, { post: async ({ ok, result }) => { await response.promise; ok(result); } });
  l.start(); await l.ready(1);
  const sync = await intercept(t, l, 'sync', async call => { waiting.resolve(); await gate.promise; return call(); });
  try {
    l.send(packet('env1'));
    await waiting.promise;
    await sleep(60);
    assert.deepEqual([l.acks.length, l.posts.length], [0, 0]);
    gate.resolve();
    await until(() => l.acks.length === 1 && l.posts.length === 1);
    sync.mock.restore();
    const b = l.posts[0];
    assert.equal(b.thread_ts, ts);
    assert.equal(b.channel, target.channel);
    assert(b.mrkdwn && b.text.startsWith(`<@${peer.user}> `));
    const code = /确认 TEST ([a-f0-9]{32})$/.exec(b.text)[1];
    l.send(packet('env2', `确认 TEST ${code}`, { thread_ts: ts, ts: '1797600103.000003' }, 'EvProof'));
    await until(() => l.acks.length === 2);
    assert(!l.events.some(x => x.confirmed));
    response.resolve();
    await until(() => l.events.some(x => x.confirmed));
    await l.stop();
    l.start(); await l.ready(2);
    l.send(packet('env3'));
    await until(() => l.acks.length === 3);
    assert.deepEqual(l.acks.map(x => x.envelope_id), ['env1','env2','env3']);
    assert.equal(l.posts.length, 1);
    assert(!JSON.stringify(l.events).includes(code));
    assert(!(await readFile(l.params.dir + '/journal', 'utf8')).includes(code));
    console.log(JSON.stringify({ case: 'real loopback socket', authAndPost: l.methods, envelopes: l.acks.length,
      takes: l.events.filter(x => x.phase === 'take').length, posts: l.posts.length, earlyEchoConfirmedBeforeHTTP: false }));
  } finally { gate.resolve(); response.resolve(); }
});
